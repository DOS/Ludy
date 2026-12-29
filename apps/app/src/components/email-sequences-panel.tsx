// SPDX-License-Identifier: AGPL-3.0-only
// Email multi-step drip automation sequences panel (#8770):
// - Modern SaaS vertical timeline (Day 0 -> +3 days -> +7 days) with @ludy/ui primitives
//   (InfoPopover, StatStrip/StatCard, Switch, DropdownMenu, Card, Badge, Sheet)
// - Zero walls of explanatory prose: R2 approval and auto-stop guidance live in compact InfoPopover triggers
// - Optional marketing coworker 3-step AI draft (always tainted draft, metered via AI budget; core works 100% with AI off)
// - Sandboxed srcDoc preview iframe (sandbox="") with HTML escaping and http(s)-only CTA links
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { MoreHorizontalIcon } from './sign/sign-icons.tsx';
import { useTranslations } from 'use-intl';
import {
  EMAIL_CAMPAIGN_MERGE_FIELDS,
  EMAIL_SEQUENCE_MAX_DELAY_HOURS,
  EMAIL_SEQUENCE_MAX_STEPS,
  EMAIL_SEQUENCE_TRIGGER_KINDS,
  EMAIL_SEQUENCE_TRIGGER_TAG_MAX_LENGTH,
  EMAIL_TEMPLATE_LOCALES,
  lintEmailCampaignContent,
  normalizeEmailSequenceTriggerConfig,
  type EmailBlock,
  type EmailSequenceDetail,
  type EmailSequenceEnrollmentStatus,
  type EmailSequenceStatus,
  type EmailSequenceStepInput,
  type EmailSequenceTriggerConfig,
  type EmailSequenceTriggerKind,
  type EmailTemplateLocale,
  type EmailTopic,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Sheet, SheetBody, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Switch } from '@ludy/ui/components/switch';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { AiActionButton } from './ai-action-button.tsx';
import { EmailBlockComposer, type EmailHeaderMergeTracker, type PreviewViewport } from './email-block-composer.tsx';
import { EmailLintChecklist } from './email-lint-checklist.tsx';
import { EmailSequenceFunnelPanel } from './email-sequence-funnel-panel.tsx';
import { EmailTemplatePicker } from './email-template-picker.tsx';
import { EmailUtmDetailBadge, EmailUtmSection, buildUtmSavePayload, hasInvalidUtmInputs } from './email-utm-section.tsx';
import { CardSkeleton, Empty, ErrorText, Field } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { resolveEmailDefaultPack } from '../lib/email-defaults.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

interface StepDraft {
  id: string;
  stepOrder: number;
  delayHours: number;
  locale: EmailTemplateLocale;
  subject: string;
  preheader: string;
  blocks: EmailBlock[];
}

let seqStepIdCounter = 0;
const nextStepId = () => `seq-step-${++seqStepIdCounter}`;

function makeUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const DELAY_PRESETS = [
  { hours: 0, key: 'delayImmediate' },
  { hours: 72, key: 'preset3d' },
  { hours: 168, key: 'preset7d' },
] as const;

const DEFAULT_STEPS: StepDraft[] = [
  {
    id: 'default-step-1',
    stepOrder: 1,
    delayHours: 0,
    locale: 'vi',
    subject: 'Chào mừng bạn đến với {{org_name}}',
    preheader: 'Cảm ơn bạn đã đăng ký nhận tin',
    blocks: [
      { type: 'heading', level: 2, text: 'Chào mừng {{recipient_name}}' },
      { type: 'text', text: 'Cảm ơn bạn đã đăng ký chủ đề {{topic_name}} từ {{org_name}}.' },
    ],
  },
  {
    id: 'default-step-2',
    stepOrder: 2,
    delayHours: 72,
    locale: 'vi',
    subject: 'Hướng dẫn nhanh dành cho bạn',
    preheader: '3 mẹo bắt đầu hiệu quả hơn',
    blocks: [
      { type: 'heading', level: 2, text: 'Hướng dẫn nhanh cho {{recipient_name}}' },
      { type: 'text', text: 'Dưới đây là một số gợi ý hữu ích giúp bạn bắt đầu cùng {{org_name}}.' },
    ],
  },
  {
    id: 'default-step-3',
    stepOrder: 3,
    delayHours: 168,
    locale: 'vi',
    subject: 'Gợi ý bước tiếp theo từ {{org_name}}',
    preheader: 'Sẵn sàng đồng hành khi bạn cần',
    blocks: [
      { type: 'heading', level: 2, text: 'Cần hỗ trợ thêm?' },
      { type: 'text', text: 'Hãy trả lời trực tiếp email này nếu bạn cần {{org_name}} tư vấn thêm.' },
    ],
  },
];

const DEFAULT_STEPS_EN: StepDraft[] = [
  {
    id: 'default-step-1',
    stepOrder: 1,
    delayHours: 0,
    locale: 'en',
    subject: 'Welcome to {{org_name}}',
    preheader: 'Thank you for subscribing',
    blocks: [
      { type: 'heading', level: 2, text: 'Welcome {{recipient_name}}' },
      { type: 'text', text: 'Thank you for subscribing to {{topic_name}} from {{org_name}}.' },
    ],
  },
  {
    id: 'default-step-2',
    stepOrder: 2,
    delayHours: 72,
    locale: 'en',
    subject: 'A quick guide to get started',
    preheader: 'Three practical tips for day one',
    blocks: [
      { type: 'heading', level: 2, text: 'Quick guide for {{recipient_name}}' },
      { type: 'text', text: 'Here are a few tips to help you get started with {{org_name}}.' },
    ],
  },
  {
    id: 'default-step-3',
    stepOrder: 3,
    delayHours: 168,
    locale: 'en',
    subject: 'Next steps from {{org_name}}',
    preheader: 'We are here whenever you need a hand',
    blocks: [
      { type: 'heading', level: 2, text: 'Need help getting set up?' },
      { type: 'text', text: 'Reply directly to this email if you need assistance from {{org_name}}.' },
    ],
  },
];

function defaultSequenceSteps(pack: LocalizationPack): StepDraft[] {
  const source = pack === 'global' ? DEFAULT_STEPS_EN : DEFAULT_STEPS;
  return source.map((s) => ({ ...s, id: nextStepId(), blocks: s.blocks.map((b) => ({ ...b })) }));
}

const STATUS_VARIANT: Record<EmailSequenceStatus, 'outline' | 'secondary' | 'default' | 'destructive'> = {
  draft: 'outline',
  pending_approval: 'secondary',
  active: 'default',
  paused: 'outline',
  archived: 'outline',
};

const ENROLLMENT_STATUS_VARIANT: Record<EmailSequenceEnrollmentStatus, 'outline' | 'secondary' | 'default' | 'destructive'> = {
  active: 'default',
  completed: 'secondary',
  stopped_unsubscribed: 'destructive',
  stopped_replied: 'secondary',
  stopped_suppressed: 'destructive',
  stopped_manual: 'outline',
  paused: 'outline',
};

const refreshSequences = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.email.sequences.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.email.sequence.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.email.sequenceFunnel.key() });
};

function readFirstButton(blocks: readonly EmailBlock[]): { label: string; url: string } {
  const b = blocks.find((item) => item.type === 'button');
  return b && b.type === 'button' ? { label: b.label, url: b.url } : { label: '', url: '' };
}

function escapeHtml(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safePreviewHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
    return null;
  } catch {
    return null;
  }
}

function stripQcPrefix(raw: string): string {
  let s = raw.trimStart();
  while (s.slice(0, 4).toLowerCase() === '[qc]') {
    s = s.slice(4).trimStart();
  }
  return s;
}

export function buildSandboxedStepPreviewHtml(
  step: Pick<StepDraft, 'subject' | 'preheader' | 'blocks' | 'locale'>,
  options?: { qcLabelEnabled?: boolean },
): string {
  const parts: string[] = [];
  for (const b of step.blocks) {
    if (b.type === 'heading') {
      const size = b.level === 1 ? '20px' : b.level === 2 ? '18px' : '16px';
      parts.push(`<h2 style="margin:0 0 12px;font-size:${size};line-height:1.35;">${escapeHtml(b.text)}</h2>`);
    } else if (b.type === 'text') {
      const toneStyle = b.tone === 'muted' ? 'font-size:12px;opacity:0.75;' : 'font-size:14px;';
      parts.push(
        `<p style="margin:0 0 12px;${toneStyle}line-height:1.6;white-space:pre-wrap;">${escapeHtml(b.text)}</p>`,
      );
    } else if (b.type === 'button') {
      const href = safePreviewHref(b.url);
      if (href) {
        parts.push(
          `<p style="margin:16px 0;"><a href="${escapeHtml(href)}" rel="noopener noreferrer" style="display:inline-block;padding:10px 16px;border-radius:6px;background:CanvasText;color:Canvas;text-decoration:none;font-size:14px;">${escapeHtml(b.label)}</a></p>`,
        );
      }
    } else if (b.type === 'image') {
      // Never load remote images inside the sandboxed preview frame; render a safe alt placeholder.
      const alt = b.alt.trim() || (step.locale === 'en' ? 'Image' : 'Hình ảnh');
      parts.push(
        `<div style="margin:12px 0;padding:14px;border:1px dashed currentColor;border-radius:6px;text-align:center;font-size:12px;opacity:0.75;">[${escapeHtml(alt)}]</div>`,
      );
    } else if (b.type === 'columns') {
      const cols = b.columns
        .map(
          (col) =>
            `<div style="flex:1 1 160px;min-width:0;">${col.heading ? `<strong style="display:block;font-size:13px;margin-bottom:4px;">${escapeHtml(col.heading)}</strong>` : ''}<p style="margin:0;font-size:13px;line-height:1.5;white-space:pre-wrap;">${escapeHtml(col.text)}</p></div>`,
        )
        .join('');
      parts.push(
        `<div style="margin:12px 0;padding:10px;border:1px solid currentColor;border-radius:6px;display:flex;flex-wrap:wrap;gap:12px;">${cols}</div>`,
      );
    } else if (b.type === 'promo') {
      const badgeHtml = b.badge
        ? `<div style="font-size:11px;font-weight:600;margin-bottom:4px;opacity:0.8;">${escapeHtml(b.badge)}</div>`
        : '';
      const btnHref = safePreviewHref(b.buttonUrl);
      const btnHtml =
        b.buttonLabel && btnHref
          ? `<p style="margin:10px 0 0;"><a href="${escapeHtml(btnHref)}" rel="noopener noreferrer" style="display:inline-block;padding:8px 14px;border-radius:6px;background:CanvasText;color:Canvas;text-decoration:none;font-size:13px;">${escapeHtml(b.buttonLabel)}</a></p>`
          : '';
      parts.push(
        `<div style="margin:12px 0;padding:12px;border:1px solid currentColor;border-radius:6px;">${badgeHtml}<strong>${escapeHtml(b.title)}</strong><p style="margin:6px 0 0;font-size:14px;white-space:pre-wrap;">${escapeHtml(b.body)}</p>${btnHtml}</div>`,
      );
    } else if (b.type === 'divider') {
      parts.push('<hr style="border:0;border-top:1px solid currentColor;opacity:0.2;margin:16px 0;" />');
    } else if (b.type === 'footer') {
      parts.push(
        `<p style="margin:14px 0 0;padding-top:10px;border-top:1px solid currentColor;opacity:0.75;font-size:12px;line-height:1.5;white-space:pre-wrap;">${escapeHtml(b.text)}</p>`,
      );
    }
  }
  const footerNote =
    step.locale === 'en'
      ? 'You received this email because you subscribed to this topic. Unsubscribe anytime.'
      : 'Bạn nhận được thư này vì đã đăng ký chủ đề tương ứng. Bạn có thể hủy đăng ký bất kỳ lúc nào.';
  const showQcPrefix = options?.qcLabelEnabled ?? true;
  const trimmedSubject = step.subject.trim();
  const displaySubject =
    showQcPrefix && !/^\[qc\]\s*/i.test(trimmedSubject) ? `[QC] ${step.subject}` : step.subject;
  return `<!doctype html><html><head><meta charset="utf-8" /></head><body style="margin:0;padding:16px;font-family:system-ui,-apple-system,sans-serif;color:CanvasText;background:Canvas;"><div style="font-size:12px;color:GrayText;margin-bottom:8px;"><strong>${escapeHtml(displaySubject)}</strong>${step.preheader ? ` | ${escapeHtml(step.preheader)}` : ''}</div><hr style="border:0;border-top:1px solid currentColor;opacity:0.2;margin:0 0 14px;" />${parts.join('')}<hr style="border:0;border-top:1px solid currentColor;opacity:0.2;margin:18px 0 10px;" /><p style="margin:0;font-size:11px;color:GrayText;">${escapeHtml(footerNote)}</p></body></html>`;
}

function formatDelayLabel(delayHours: number, t: ReturnType<typeof useTranslations<'email.sequences'>>): string {
  if (delayHours === 0) return t('delayImmediate');
  if (delayHours % 24 === 0) return t('delayDays', { days: String(delayHours / 24) });
  return t('delayHours', { hours: String(delayHours) });
}

export function formatSequenceTriggerBadge(
  triggerKind: EmailSequenceTriggerKind,
  triggerConfig: EmailSequenceTriggerConfig | null | undefined,
  t: ReturnType<typeof useTranslations<'email.sequences'>>,
): string {
  if (triggerKind === 'tag_added' && triggerConfig?.tag) {
    return t('triggerBadgeTag', { tag: triggerConfig.tag });
  }
  if ((triggerKind === 'deal_won' || triggerKind === 'deal_lost') && triggerConfig?.stageId) {
    return t('triggerBadgeStageFiltered', { trigger: t(`triggerKind.${triggerKind}`) });
  }
  return t(`triggerKind.${triggerKind}`);
}

function stoppedTotal(counts: EmailSequenceDetail['counts']): number {
  return counts.stoppedUnsubscribed + counts.stoppedReplied + counts.stoppedSuppressed + counts.stoppedManual;
}

export function EmailSequencesPanel({
  topics,
  role,
  active = true,
  localizationPack,
}: {
  topics: readonly EmailTopic[];
  role: 'owner' | 'admin' | 'member';
  active?: boolean;
  localizationPack?: LocalizationPack | undefined;
}) {
  const t = useTranslations('email.sequences');
  const tTemplates = useTranslations('email.templates');
  const tUtm = useTranslations('email.utm');
  const f = useFormat();
  const effectivePack = resolveEmailDefaultPack(localizationPack);
  const canApprove = role === 'owner' || role === 'admin';
  const activeTopics = topics.filter((tp) => tp.archivedAt === null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const [sheetOpen, setSheetOpen] = useState(false);
  useEffect(() => {
    if (!active) {
      setSheetOpen(false);
      setSelectedId(null);
    }
  }, [active]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingWasApproved, setEditingWasApproved] = useState(false);

  const [name, setName] = useState('');
  const [topicId, setTopicId] = useState(activeTopics[0]?.id ?? '');
  const [triggerKind, setTriggerKind] = useState<EmailSequenceTriggerKind>('topic_subscribed');
  const [triggerTag, setTriggerTag] = useState('');
  const [triggerStageId, setTriggerStageId] = useState<string | null>(null);
  const [triggerError, setTriggerError] = useState<string | null>(null);
  const [stopOnReply, setStopOnReply] = useState(true);
  const [stopOnUnsubscribe, setStopOnUnsubscribe] = useState(true);
  const [utmEnabled, setUtmEnabled] = useState(true);
  const [utmSource, setUtmSource] = useState('');
  const [utmMedium, setUtmMedium] = useState('');
  const [utmCampaign, setUtmCampaign] = useState('');
  const [utmContent, setUtmContent] = useState('');
  const [utmError, setUtmError] = useState<string | null>(null);
  const [aiDrafted, setAiDrafted] = useState(false);
  const [steps, setSteps] = useState<StepDraft[]>(() => defaultSequenceSteps(effectivePack));
  const [activeStepIdx, setActiveStepIdx] = useState(0);
  const [stepTemplateGen, setStepTemplateGen] = useState(0);
  const [stepPreviewViewport, setStepPreviewViewport] = useState<PreviewViewport>('desktop');
  const [templateLengthWarning, setTemplateLengthWarning] = useState(false);
  const mergeTrackerRef = useRef<EmailHeaderMergeTracker | null>(null);
  const stepEditEpochRef = useRef(0);
  const [aiGoal, setAiGoal] = useState('');
  const [aiLang, setAiLang] = useState<EmailTemplateLocale>(effectivePack === 'global' ? 'en' : 'vi');
  const [rejectReason, setRejectReason] = useState('');
  const [enrollContactId, setEnrollContactId] = useState('');
  const [enrollContactSearch, setEnrollContactSearch] = useState('');

  useEffect(() => {
    setEnrollContactId('');
    setEnrollContactSearch('');
  }, [selectedId]);

  const listQuery = useQuery(orpc.email.sequences.queryOptions({ input: {} }));
  const marketingStatusQuery = useQuery({
    ...orpc.email.marketingStatus.queryOptions(),
    enabled: active,
  });
  const detailQuery = useQuery({
    ...orpc.email.sequence.queryOptions({ input: { id: selectedId ?? '' } }),
    enabled: Boolean(selectedId),
  });
  const detailForContacts = detailQuery.data;
  const trimmedEnrollSearch = enrollContactSearch.trim();
  const eligibleContactsQuery = useQuery({
    ...orpc.email.contacts.queryOptions({
      input: {
        topicId: detailForContacts?.topicId,
        status: 'subscribed',
        ...(trimmedEnrollSearch ? { query: trimmedEnrollSearch } : {}),
        limit: 100,
      },
    }),
    enabled: active && detailForContacts?.status === 'active' && Boolean(detailForContacts.topicId),
  });
  const eligibleEnrollContacts = (eligibleContactsQuery.data?.contacts ?? []).filter(
    (c) => !c.suppressed && c.erasedAt === null && c.valueNorm,
  );
  const selectedEnrollContactValid = eligibleEnrollContacts.some((c) => c.id === enrollContactId);

  const createMutation = useMutation({
    ...orpc.email.createSequence.mutationOptions(),
    onSuccess: (created) => {
      refreshSequences();
      if (activeRef.current) setSelectedId(created.id);
      setSheetOpen(false);
      toast(t('createdToast'), 'success');
    },
  });

  const updateMutation = useMutation({
    ...orpc.email.updateSequence.mutationOptions(),
    onSuccess: (updated) => {
      refreshSequences();
      if (activeRef.current) setSelectedId(updated.id);
      setSheetOpen(false);
      toast(t('updatedToast'), 'success');
    },
  });

  const submitMutation = useMutation({
    ...orpc.email.submitSequence.mutationOptions(),
    onSuccess: () => {
      refreshSequences();
      toast(t('submittedToast'), 'success');
    },
  });

  const decideMutation = useMutation({
    ...orpc.email.decideSequence.mutationOptions(),
    onSuccess: (_data, vars) => {
      refreshSequences();
      setRejectReason('');
      toast(vars.decision === 'approve' ? t('approvedToast') : t('rejectedToast'), 'success');
    },
  });

  const pauseMutation = useMutation({
    ...orpc.email.pauseSequence.mutationOptions(),
    onSuccess: () => {
      refreshSequences();
      toast(t('pausedToast'), 'success');
    },
  });

  const resumeMutation = useMutation({
    ...orpc.email.resumeSequence.mutationOptions(),
    onSuccess: () => {
      refreshSequences();
      toast(t('resumedToast'), 'success');
    },
  });

  const enrollMutation = useMutation({
    ...orpc.email.enrollSequence.mutationOptions(),
    onSuccess: (res) => {
      refreshSequences();
      setEnrollContactId('');
      toast(res.alreadyEnrolled ? t('alreadyEnrolledToast') : t('enrolledToast'), 'success');
    },
  });

  const stopEnrollmentMutation = useMutation({
    ...orpc.email.stopSequenceEnrollment.mutationOptions(),
    onSuccess: () => {
      refreshSequences();
      toast(t('enrollmentStoppedToast'), 'success');
    },
  });

  const aiDraftMutation = useMutation(orpc.email.draftSequenceWithAi.mutationOptions());

  const openCreate = () => {
    setEditingId(null);
    setEditingWasApproved(false);
    setName('');
    setTopicId(activeTopics[0]?.id ?? '');
    setTriggerKind('topic_subscribed');
    setTriggerTag('');
    setTriggerStageId(null);
    setTriggerError(null);
    setStopOnReply(true);
    setStopOnUnsubscribe(true);
    setUtmEnabled(true);
    setUtmSource('');
    setUtmMedium('');
    setUtmCampaign('');
    setUtmContent('');
    setUtmError(null);
    setAiDrafted(false);
    setAiGoal('');
    setAiLang(effectivePack === 'global' ? 'en' : 'vi');
    setSteps(defaultSequenceSteps(effectivePack));
    setActiveStepIdx(0);
    setTemplateLengthWarning(false);
    setSheetOpen(true);
  };

  const openEdit = (detail: EmailSequenceDetail) => {
    setEditingId(detail.id);
    setEditingWasApproved(detail.status !== 'draft' || detail.approvedContentHash !== null);
    setName(detail.name);
    setTopicId(detail.topicId);
    setTriggerKind(detail.triggerKind);
    setTriggerTag(detail.triggerConfig?.tag ?? '');
    setTriggerStageId(detail.triggerConfig?.stageId ?? null);
    setTriggerError(null);
    setStopOnReply(detail.stopOnReply);
    setStopOnUnsubscribe(detail.stopOnUnsubscribe);
    setUtmEnabled(detail.utmEnabled);
    setUtmSource(detail.utmSource ?? '');
    setUtmMedium(detail.utmMedium ?? '');
    setUtmCampaign(detail.utmCampaign ?? '');
    setUtmContent(detail.utmContent ?? '');
    setUtmError(null);
    setAiDrafted(detail.aiDrafted);
    setAiGoal('');
    setSteps(
      detail.steps.map((s) => ({
        id: s.id,
        stepOrder: s.stepOrder,
        delayHours: s.delayHours,
        locale: s.locale,
        subject: s.subject,
        preheader: s.preheader ?? '',
        blocks: s.blocks.map((b) => ({ ...b })),
      })),
    );
    setActiveStepIdx(0);
    setTemplateLengthWarning(false);
    setSheetOpen(true);
  };

  const reindexSteps = (next: StepDraft[]): StepDraft[] =>
    next.map((s, idx) => ({ ...s, stepOrder: idx + 1 }));

  const updateActiveStep = (patch: Partial<StepDraft>) => {
    setSteps((prev) => prev.map((s, idx) => (idx === activeStepIdx ? { ...s, ...patch } : s)));
  };

  const addStep = () => {
    if (steps.length >= EMAIL_SEQUENCE_MAX_STEPS) return;
    const nextOrder = steps.length + 1;
    const nextSteps = reindexSteps([
      ...steps,
      {
        id: nextStepId(),
        stepOrder: nextOrder,
        delayHours: 72,
        locale: steps[steps.length - 1]?.locale ?? (effectivePack === 'global' ? 'en' : 'vi'),
        subject: t('newStepDefaultSubject', { step: String(nextOrder) }),
        preheader: '',
        blocks: [{ type: 'text', text: t('newStepDefaultBody') }],
      },
    ]);
    setSteps(nextSteps);
    setActiveStepIdx(nextSteps.length - 1);
  };

  const removeStep = (index: number) => {
    if (steps.length <= 1) return;
    const nextSteps = reindexSteps(steps.filter((_, idx) => idx !== index));
    setSteps(nextSteps);
    setActiveStepIdx(Math.min(activeStepIdx, nextSteps.length - 1));
  };

  const moveStep = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= steps.length) return;
    const copy = [...steps];
    const [moved] = copy.splice(index, 1);
    copy.splice(target, 0, moved!);
    setSteps(reindexSteps(copy));
    setActiveStepIdx(target);
  };

  const handleSave = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !topicId || steps.length === 0) return;
    const rawTriggerConfig: EmailSequenceTriggerConfig | null =
      triggerKind === 'tag_added'
        ? { tag: triggerTag.trim() }
        : (triggerKind === 'deal_won' || triggerKind === 'deal_lost') && triggerStageId
          ? { stageId: triggerStageId }
          : null;
    const checkedTrigger = normalizeEmailSequenceTriggerConfig(triggerKind, rawTriggerConfig);
    if (!checkedTrigger.ok) {
      setTriggerError(triggerKind === 'tag_added' ? t('triggerTagRequired') : checkedTrigger.message);
      return;
    }
    setTriggerError(null);
    if (utmEnabled && hasInvalidUtmInputs({ utmEnabled, utmSource, utmMedium, utmCampaign, utmContent })) {
      setUtmError(tUtm('invalidParamError'));
      return;
    }
    setUtmError(null);
    const payloadSteps: EmailSequenceStepInput[] = steps.map((s, idx) => {
      const cleanedBlocks = s.blocks.filter((b) => (b.type === 'button' ? Boolean(b.label.trim() && b.url.trim()) : true));
      return {
        stepOrder: idx + 1,
        delayHours: Math.max(0, Math.min(EMAIL_SEQUENCE_MAX_DELAY_HOURS, Math.trunc(s.delayHours))),
        locale: s.locale,
        subject: s.subject.trim(),
        preheader: s.preheader.trim() || null,
        blocks: cleanedBlocks.length > 0 ? cleanedBlocks : [{ type: 'text', text: s.subject.trim() }],
      };
    });
    const utmPayload = buildUtmSavePayload({ utmEnabled, utmSource, utmMedium, utmCampaign, utmContent });
    if (editingId) {
      updateMutation.mutate({
        id: editingId,
        name: name.trim(),
        topicId,
        triggerKind,
        triggerConfig: checkedTrigger.value,
        stopOnReply,
        stopOnUnsubscribe,
        ...utmPayload,
        aiDrafted,
        steps: payloadSteps,
        idempotencyKey: crypto.randomUUID(),
      });
    } else {
      createMutation.mutate({
        name: name.trim(),
        topicId,
        triggerKind,
        triggerConfig: checkedTrigger.value,
        stopOnReply,
        stopOnUnsubscribe,
        ...utmPayload,
        aiDrafted,
        steps: payloadSteps,
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  const activeStep = steps[activeStepIdx] ?? steps[0];
  const qcLabelEnabled = marketingStatusQuery.data?.setting?.qcLabelEnabled ?? (effectivePack !== 'global');
  const activeStepLint = activeStep
    ? lintEmailCampaignContent({
        subject: activeStep.subject,
        preheader: activeStep.preheader,
        blocks: activeStep.blocks,
        qcLabelEnabled,
      })
    : [];
  const activeButton = activeStep ? readFirstButton(activeStep.blocks) : { label: '', url: '' };
  const sequences = listQuery.data?.sequences ?? [];
  const detail = detailQuery.data;

  return (
    <div className="space-y-5" data-testid="email-sequences-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <InfoPopover label={t('aboutInfoAria')} title={t('title')}>
            {t('subtitle')}
          </InfoPopover>
        </div>
        <Button
          type="button"
          className={TOUCH_BUTTON}
          onClick={openCreate}
          disabled={activeTopics.length === 0}
          data-testid="email-sequence-new-button"
        >
          {t('newButton')}
        </Button>
      </div>

      {activeTopics.length === 0 && (
        <p className="text-sm text-muted-foreground" role="status">
          {t('noTopicsHint')}
        </p>
      )}

      {listQuery.isError ? (
        <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
      ) : listQuery.isPending ? (
        <CardSkeleton />
      ) : sequences.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.45fr)]">
          <div className="space-y-2.5" role="list" aria-label={t('listAria')}>
            {sequences.map((seq) => {
              const isSelected = seq.id === selectedId;
              const stopped = stoppedTotal(seq.counts);
              return (
                <Card
                  key={seq.id}
                  role="listitem"
                  padding="sm"
                  className={isSelected ? 'border-primary bg-primary/5 transition-colors' : 'transition-colors hover:bg-muted/30'}
                  data-testid="email-sequence-card"
                >
                  <button
                    type="button"
                    className="w-full text-left space-y-2 rounded-md p-1 transition-transform active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setSelectedId(seq.id)}
                    aria-pressed={isSelected}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-foreground truncate">{seq.name}</span>
                      <Badge variant={STATUS_VARIANT[seq.status]}>{t(`status.${seq.status}`)}</Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <Badge variant="outline" data-testid="email-sequence-trigger-badge">
                        {formatSequenceTriggerBadge(seq.triggerKind, seq.triggerConfig, t)}
                      </Badge>
                      <Badge variant="outline">{seq.topicName}</Badge>
                      <Badge variant="outline" className="tabular-nums">{t('stepCountBadge', { count: String(seq.stepCount) })}</Badge>
                      {seq.aiDrafted && <Badge variant="secondary">{t('aiDraftBadge')}</Badge>}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <Badge variant="default" className="tabular-nums">{t('pillActive', { count: String(seq.counts.active) })}</Badge>
                      <Badge variant="secondary" className="tabular-nums">{t('pillCompleted', { count: String(seq.counts.completed) })}</Badge>
                      <Badge variant="outline" className="tabular-nums">{t('pillStopped', { count: String(stopped) })}</Badge>
                    </div>
                  </button>
                </Card>
              );
            })}
          </div>

          <div>
            {!selectedId ? (
              <Card padding="md">
                <p className="text-sm text-muted-foreground">{t('selectHint')}</p>
              </Card>
            ) : detailQuery.isError ? (
              <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>
            ) : !detail ? (
              <CardSkeleton />
            ) : (
              <Card padding="md" className="space-y-5" data-testid="email-sequence-detail">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base font-semibold text-foreground">{detail.name}</h3>
                      <Badge variant={STATUS_VARIANT[detail.status]}>{t(`status.${detail.status}`)}</Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline" data-testid="email-sequence-detail-trigger">
                        {formatSequenceTriggerBadge(detail.triggerKind, detail.triggerConfig, t)}
                      </Badge>
                      <Badge variant="outline">{detail.topicName}</Badge>
                      {detail.stopOnReply && <Badge variant="secondary">{t('stopOnReplyShort')}</Badge>}
                      {detail.stopOnUnsubscribe && <Badge variant="secondary">{t('stopOnUnsubscribeShort')}</Badge>}
                      <EmailUtmDetailBadge
                        utmEnabled={detail.utmEnabled}
                        utmSource={detail.utmSource}
                        utmMedium={detail.utmMedium}
                        utmCampaign={detail.utmCampaign}
                        fallbackName={detail.name}
                        fallbackCampaignSlug="sequence"
                        testId="email-sequence-detail-utm"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {detail.status !== 'archived' && (canApprove || (detail.status !== 'active' && detail.status !== 'paused')) && (
                      <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => openEdit(detail)}>
                        {t('editButton')}
                      </Button>
                    )}
                    {detail.status === 'draft' && (
                      <Button
                        type="button"
                        className={TOUCH_BUTTON}
                        disabled={submitMutation.isPending}
                        onClick={() => submitMutation.mutate({ id: detail.id, idempotencyKey: crypto.randomUUID() })}
                        data-testid="email-sequence-submit-button"
                      >
                        {t('submitButton')}
                      </Button>
                    )}
                    {detail.status === 'active' && canApprove && (
                      <Button
                        type="button"
                        variant="outline"
                        className={TOUCH_BUTTON}
                        disabled={pauseMutation.isPending}
                        onClick={() => pauseMutation.mutate({ id: detail.id, idempotencyKey: crypto.randomUUID() })}
                        data-testid="email-sequence-pause-button"
                      >
                        {t('pauseButton')}
                      </Button>
                    )}
                    {detail.status === 'paused' && canApprove && (
                      <Button
                        type="button"
                        className={TOUCH_BUTTON}
                        disabled={resumeMutation.isPending}
                        onClick={() => resumeMutation.mutate({ id: detail.id, idempotencyKey: crypto.randomUUID() })}
                        data-testid="email-sequence-resume-button"
                      >
                        {t('resumeButton')}
                      </Button>
                    )}
                  </div>
                </div>

                {detail.status === 'pending_approval' && (
                  <div className="rounded-lg border border-border bg-muted/40 p-3 space-y-3" data-testid="email-sequence-approval-box">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className="text-sm font-medium text-foreground">{t('approvalBannerTitle')}</span>
                        <InfoPopover label={t('approvalInfoAria')} title={t('approvalBannerTitle')}>
                          {t('approvalBannerBody')}
                        </InfoPopover>
                      </div>
                      {canApprove ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            className={TOUCH_BUTTON}
                            disabled={decideMutation.isPending}
                            onClick={() =>
                              decideMutation.mutate({
                                id: detail.id,
                                decision: 'approve',
                                expectedContentHash: detail.currentContentHash,
                                idempotencyKey: crypto.randomUUID(),
                              })
                            }
                            data-testid="email-sequence-approve-button"
                          >
                            {t('approveButton')}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            className={TOUCH_BUTTON}
                            disabled={decideMutation.isPending}
                            onClick={() =>
                              decideMutation.mutate({
                                id: detail.id,
                                decision: 'reject',
                                expectedContentHash: detail.currentContentHash,
                                reason: rejectReason.trim() || null,
                                idempotencyKey: crypto.randomUUID(),
                              })
                            }
                            data-testid="email-sequence-reject-button"
                          >
                            {t('rejectButton')}
                          </Button>
                        </div>
                      ) : (
                        <Badge variant="outline">{t('approvalAdminOnly')}</Badge>
                      )}
                    </div>
                    {canApprove && (
                      <DisclosureCard title={t('rejectReasonLabel')}>
                        <Input
                          aria-label={t('rejectReasonLabel')}
                          value={rejectReason}
                          onChange={(e) => setRejectReason(e.target.value)}
                          placeholder={t('rejectReasonPlaceholder')}
                        />
                      </DisclosureCard>
                    )}
                    {decideMutation.error && <ErrorText>{errorMessage(decideMutation.error)}</ErrorText>}
                  </div>
                )}

                {submitMutation.error && <ErrorText>{errorMessage(submitMutation.error)}</ErrorText>}
                {pauseMutation.error && <ErrorText>{errorMessage(pauseMutation.error)}</ErrorText>}
                {resumeMutation.error && <ErrorText>{errorMessage(resumeMutation.error)}</ErrorText>}

                <StatStrip columns={3}>
                  <StatCard density="compact" label={t('counterActive')} value={detail.counts.active} />
                  <StatCard density="compact" label={t('counterCompleted')} value={detail.counts.completed} />
                  <StatCard
                    density="compact"
                    label={t('counterStopped')}
                    value={stoppedTotal(detail.counts)}
                    info={
                      <InfoPopover label={t('stoppedBreakdownAria')} title={t('counterStopped')}>
                        {t('stoppedBreakdown', {
                          unsubscribed: String(detail.counts.stoppedUnsubscribed),
                          replied: String(detail.counts.stoppedReplied),
                          suppressed: String(detail.counts.stoppedSuppressed),
                          manual: String(detail.counts.stoppedManual),
                        })}
                      </InfoPopover>
                    }
                  />
                </StatStrip>

                <EmailSequenceFunnelPanel sequenceId={detail.id} />

                <div className="space-y-3">
                  <h4 className="text-sm font-medium text-foreground">{t('timelineHeading')}</h4>
                  <ol className="relative space-y-3 pl-7 before:absolute before:left-3 before:top-3 before:bottom-3 before:w-px before:bg-border" data-testid="email-sequence-timeline">
                    {detail.steps.map((step) => {
                      const stepCount = detail.stepCounts.find((sc) => sc.stepOrder === step.stepOrder)?.count ?? 0;
                      return (
                        <li key={step.id} className="relative">
                          <span
                            aria-hidden="true"
                            className="absolute -left-7 top-2.5 flex size-6 items-center justify-center rounded-full border border-border bg-card text-xs font-semibold text-foreground"
                          >
                            {step.stepOrder}
                          </span>
                          <div className="rounded-lg border border-border bg-card p-3 space-y-1">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <Badge variant="secondary">{formatDelayLabel(step.delayHours, t)}</Badge>
                              <span className="text-xs text-muted-foreground tabular-nums">
                                {t('stepReachedCount', { count: String(stepCount) })}
                              </span>
                            </div>
                            <p className="text-sm font-medium text-foreground">{step.subject}</p>
                            {step.preheader && <p className="text-xs text-muted-foreground truncate">{step.preheader}</p>}
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                </div>

                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-sm font-medium text-foreground">{t('enrollmentsHeading')}</h4>
                    {detail.status === 'active' && (
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          type="search"
                          aria-label={t('manualEnrollSearchLabel')}
                          placeholder={t('manualEnrollSearchPlaceholder')}
                          className="min-h-[44px] w-48"
                          value={enrollContactSearch}
                          onChange={(e) => setEnrollContactSearch(e.target.value)}
                          data-testid="email-sequence-enroll-search"
                        />
                        <NativeSelect
                          aria-label={t('manualEnrollContactLabel')}
                          className="min-h-[44px] min-w-[200px]"
                          value={selectedEnrollContactValid ? enrollContactId : ''}
                          onChange={(e) => setEnrollContactId(e.target.value)}
                          data-testid="email-sequence-enroll-select"
                        >
                          <NativeSelectOption value="">{t('manualEnrollPlaceholder')}</NativeSelectOption>
                          {eligibleEnrollContacts.map((c) => (
                            <NativeSelectOption key={c.id} value={c.id}>
                              {c.partyName ? `${c.partyName} (${c.valueNorm})` : c.valueNorm}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={TOUCH_BUTTON}
                          disabled={enrollMutation.isPending || !selectedEnrollContactValid}
                          onClick={() => {
                            if (!selectedEnrollContactValid) return;
                            enrollMutation.mutate({
                              sequenceId: detail.id,
                              contactPointId: enrollContactId,
                              idempotencyKey: makeUuid(),
                            });
                          }}
                          data-testid="email-sequence-enroll-button"
                        >
                          {t('manualEnrollButton')}
                        </Button>
                      </div>
                    )}
                  </div>
                  {enrollMutation.error && <ErrorText>{errorMessage(enrollMutation.error)}</ErrorText>}
                  {detail.enrollments.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t('enrollmentsEmpty')}</p>
                  ) : (
                    <div className="overflow-x-auto">
                      <Table>
                        <TableCaption className="sr-only">{t('enrollmentsHeading')}</TableCaption>
                        <TableHeader>
                          <TableRow>
                            <TableHead>{t('colContact')}</TableHead>
                            <TableHead>{t('colStatus')}</TableHead>
                            <TableHead>{t('colStep')}</TableHead>
                            <TableHead>{t('colNextSend')}</TableHead>
                            <TableHead>{t('colActions')}</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {detail.enrollments.map((enr) => (
                            <TableRow key={enr.id}>
                              <TableCell>
                                <div className="text-sm font-medium text-foreground">{enr.contactName || enr.contactEmail || enr.contactPointId.slice(0, 8)}</div>
                                {enr.contactEmail && <div className="text-xs text-muted-foreground">{enr.contactEmail}</div>}
                              </TableCell>
                              <TableCell>
                                <Badge variant={ENROLLMENT_STATUS_VARIANT[enr.status]}>{t(`enrollmentStatus.${enr.status}`)}</Badge>
                              </TableCell>
                              <TableCell className="tabular-nums">
                                {enr.currentStep}/{detail.stepCount}
                              </TableCell>
                              <TableCell className="text-xs text-muted-foreground tabular-nums">
                                {enr.nextSendAt ? f.dateTime(enr.nextSendAt) : '-'}
                              </TableCell>
                              <TableCell>
                                {(enr.status === 'active' || enr.status === 'paused') && (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className={TOUCH_BUTTON}
                                    disabled={stopEnrollmentMutation.isPending}
                                    onClick={() =>
                                      stopEnrollmentMutation.mutate({
                                        enrollmentId: enr.id,
                                        idempotencyKey: crypto.randomUUID(),
                                      })
                                    }
                                  >
                                    {t('stopEnrollmentButton')}
                                  </Button>
                                )}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </div>
              </Card>
            )}
          </div>
        </div>
      )}

      <Sheet open={active && sheetOpen} onOpenChange={setSheetOpen}>
        <SheetContent closeLabel={t('cancelButton')} className="w-full sm:max-w-5xl">
          <form onSubmit={handleSave} className="flex min-h-0 flex-1 flex-col">
            <SheetHeader>
              <div className="flex items-center gap-1.5">
                <SheetTitle>{editingId ? t('editTitle') : t('createTitle')}</SheetTitle>
                <InfoPopover
                  label={t('sheetInfoAria')}
                  title={editingWasApproved ? t('editResetTitle') : t('approvalBannerTitle')}
                >
                  {editingWasApproved ? t('editResetApprovalWarning') : t('sheetDescription')}
                </InfoPopover>
              </div>
            </SheetHeader>

            <SheetBody className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t('nameLabel')}>
                  {(control) => (
                    <Input
                      {...control}
                      required
                      maxLength={160}
                      className="min-h-[44px]"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder={t('namePlaceholder')}
                      data-testid="email-sequence-name-input"
                    />
                  )}
                </Field>
                <Field label={t('topicLabel')}>
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="w-full min-h-[44px]"
                      value={topicId}
                      onChange={(e) => setTopicId(e.target.value)}
                      data-testid="email-sequence-topic-select"
                    >
                      {activeTopics.map((tp) => (
                        <NativeSelectOption key={tp.id} value={tp.id}>
                          {tp.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t('triggerLabel')}>
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="w-full min-h-[44px]"
                      value={triggerKind}
                      onChange={(e) => {
                        const next = e.target.value as EmailSequenceTriggerKind;
                        if (next !== triggerKind) {
                          setTriggerStageId(null);
                        }
                        setTriggerKind(next);
                        setTriggerError(null);
                        if (next !== 'tag_added') setTriggerTag('');
                      }}
                      data-testid="email-sequence-trigger-select"
                    >
                      {EMAIL_SEQUENCE_TRIGGER_KINDS.map((kind) => (
                        <NativeSelectOption key={kind} value={kind}>
                          {t(`triggerKind.${kind}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
                {triggerKind === 'tag_added' ? (
                  <Field label={t('triggerTagLabel')}>
                    {(control) => (
                      <Input
                        {...control}
                        required
                        maxLength={EMAIL_SEQUENCE_TRIGGER_TAG_MAX_LENGTH}
                        className="min-h-[44px]"
                        value={triggerTag}
                        onChange={(e) => {
                          setTriggerTag(e.target.value);
                          if (triggerError) setTriggerError(null);
                        }}
                        placeholder={t('triggerTagPlaceholder')}
                        data-testid="email-sequence-trigger-tag-input"
                      />
                    )}
                  </Field>
                ) : (
                  <div className="flex items-end">
                    <p className="text-xs text-muted-foreground pb-2" data-testid="email-sequence-trigger-hint">
                      {t('triggerConsentHint')}
                    </p>
                  </div>
                )}
              </div>
              {triggerError && <ErrorText>{triggerError}</ErrorText>}

              <div className="flex flex-wrap items-center gap-4 rounded-lg border border-border px-3 py-2">
                <label className="inline-flex min-h-[44px] items-center gap-2 text-sm text-foreground cursor-pointer">
                  <Switch checked={stopOnReply} onCheckedChange={(c) => setStopOnReply(Boolean(c))} />
                  <span>{t('stopOnReplyShort')}</span>
                </label>
                <label className="inline-flex min-h-[44px] items-center gap-2 text-sm text-foreground cursor-pointer">
                  <Switch checked={stopOnUnsubscribe} onCheckedChange={(c) => setStopOnUnsubscribe(Boolean(c))} />
                  <span>{t('stopOnUnsubscribeShort')}</span>
                </label>
                <InfoPopover label={t('autoStopInfoAria')} title={t('autoStopInfoTitle')}>
                  {t('autoStopInfoBody')}
                </InfoPopover>
              </div>

              <EmailUtmSection
                testIdPrefix="email-sequence-utm"
                utmEnabled={utmEnabled}
                utmSource={utmSource}
                utmMedium={utmMedium}
                utmCampaign={utmCampaign}
                utmContent={utmContent}
                onUtmEnabledChange={setUtmEnabled}
                onUtmSourceChange={setUtmSource}
                onUtmMediumChange={setUtmMedium}
                onUtmCampaignChange={setUtmCampaign}
                onUtmContentChange={setUtmContent}
                fallbackName={name}
                fallbackCampaignSlug="sequence"
                defaultContentValue={`step-${(activeStep?.stepOrder ?? 1)}`}
                sampleUrl={activeButton.url}
                localizationPack={effectivePack}
              />
              {utmError && <ErrorText>{utmError}</ErrorText>}

              <div className="rounded-lg border border-border bg-muted/30 p-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium text-foreground">
                    {t('aiSectionTitle')}
                  </span>
                  <NativeSelect
                    aria-label={t('localeLabel')}
                    className="min-h-[44px]"
                    value={aiLang}
                    onChange={(e) => setAiLang(e.target.value as EmailTemplateLocale)}
                  >
                    {EMAIL_TEMPLATE_LOCALES.map((loc) => (
                      <NativeSelectOption key={loc} value={loc}>
                        {loc === 'vi' ? 'Tiếng Việt' : 'English'}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <Input
                    aria-label={t('aiGoalLabel')}
                    maxLength={2000}
                    className="flex-1"
                    value={aiGoal}
                    onChange={(e) => setAiGoal(e.target.value)}
                    placeholder={t('aiGoalPlaceholder')}
                    data-testid="email-sequence-ai-goal-input"
                  />
                  <AiActionButton
                    aiModule="email"
                    type="button"
                    variant="outline"
                    className={`${TOUCH_BUTTON} shrink-0`}
                    disabled={aiDraftMutation.isPending || !aiGoal.trim()}
                    data-testid="email-sequence-ai-draft-button"
                    onClick={() => {
                      const chosenTopic = activeTopics.find((tp) => tp.id === topicId);
                      aiDraftMutation.mutate(
                        {
                          goal: aiGoal.trim(),
                          topicName: chosenTopic?.name ?? null,
                          language: aiLang,
                        },
                        {
                          onSuccess: (res) => {
                            setName((prev) => (prev.trim() ? prev : res.name));
                            if (res.utmCampaign) {
                              const suggestedUtmCampaign = res.utmCampaign;
                              setUtmCampaign((prev) => (prev.trim() ? prev : suggestedUtmCampaign));
                            }
                            setAiDrafted(true);
                            setSteps(
                              res.steps.map((s) => ({
                                id: nextStepId(),
                                stepOrder: s.stepOrder,
                                delayHours: s.delayHours,
                                locale: s.locale,
                                subject: s.subject,
                                preheader: s.preheader,
                                blocks: s.blocks,
                              })),
                            );
                            setActiveStepIdx(0);
                            toast(t('aiDraftReadyToast'), 'success');
                          },
                        },
                      );
                    }}
                  >
                    {aiDraftMutation.isPending ? t('aiDraftingButton') : t('aiDraftButton')}
                  </AiActionButton>
                </div>
                {aiDraftMutation.error && <ErrorText>{errorMessage(aiDraftMutation.error)}</ErrorText>}
              </div>

              <div className="grid gap-4 lg:grid-cols-[230px_minmax(0,1fr)]">
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-sm font-medium text-foreground">{t('timelineHeading')}</h4>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TOUCH_BUTTON}
                      onClick={addStep}
                      disabled={steps.length >= EMAIL_SEQUENCE_MAX_STEPS}
                      data-testid="email-sequence-add-step-button"
                    >
                      {t('addStepButton')}
                    </Button>
                  </div>
                  <ol className="relative space-y-2 pl-6 before:absolute before:left-2.5 before:top-3 before:bottom-3 before:w-px before:bg-border">
                    {steps.map((step, idx) => {
                      const isCurrent = idx === activeStepIdx;
                      return (
                        <li key={step.id} className="relative">
                          <span
                            aria-hidden="true"
                            className={`absolute -left-6 top-3 flex size-5 items-center justify-center rounded-full border text-xs font-semibold tabular-nums ${isCurrent ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card text-muted-foreground'}`}
                          >
                            {idx + 1}
                          </span>
                          <div
                            className={`flex items-start gap-1 rounded-lg border p-2 transition-colors ${isCurrent ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/30'}`}
                          >
                            <button
                              type="button"
                              className="min-h-[44px] min-w-0 flex-1 text-left space-y-1 rounded-sm py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              onClick={() => setActiveStepIdx(idx)}
                              aria-current={isCurrent ? 'step' : undefined}
                            >
                              <Badge variant={isCurrent ? 'default' : 'secondary'}>
                                {formatDelayLabel(step.delayHours, t)}
                              </Badge>
                              <p className="truncate text-xs font-medium text-foreground">
                                {step.subject || t('untitledStep')}
                              </p>
                            </button>
                            <DropdownMenu>
                              <DropdownMenuTrigger
                                type="button"
                                aria-label={t('stepMenuAria', { step: String(idx + 1) })}
                                className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8 md:min-w-8"
                              >
                                <MoreHorizontalIcon className="size-4" />
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem disabled={idx === 0} onClick={() => moveStep(idx, -1)}>
                                  {t('moveUpAria')}
                                </DropdownMenuItem>
                                <DropdownMenuItem disabled={idx === steps.length - 1} onClick={() => moveStep(idx, 1)}>
                                  {t('moveDownAria')}
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem disabled={steps.length <= 1} onClick={() => removeStep(idx)}>
                                  {t('removeStepAria')}
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                </div>

                {activeStep && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-end gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {DELAY_PRESETS.map((preset) => (
                          <Button
                            key={preset.hours}
                            type="button"
                            size="sm"
                            variant={activeStep.delayHours === preset.hours ? 'default' : 'outline'}
                            className={TOUCH_BUTTON}
                            onClick={() => updateActiveStep({ delayHours: preset.hours })}
                          >
                            {t(preset.key)}
                          </Button>
                        ))}
                      </div>
                      <div className="w-28">
                        <Field label={t('delayHoursShort')}>
                          {(control) => (
                            <Input
                              {...control}
                              type="number"
                              min={0}
                              max={EMAIL_SEQUENCE_MAX_DELAY_HOURS}
                              value={String(activeStep.delayHours)}
                              onChange={(e) => {
                                const n = Number(e.target.value);
                                updateActiveStep({
                                  delayHours: Number.isFinite(n) && n >= 0 ? Math.min(EMAIL_SEQUENCE_MAX_DELAY_HOURS, Math.trunc(n)) : 0,
                                });
                              }}
                            />
                          )}
                        </Field>
                      </div>
                      <div className="w-32">
                        <Field label={t('localeLabel')}>
                          {(control) => (
                            <NativeSelect
                              {...control}
                              className="w-full min-h-[44px]"
                              value={activeStep.locale}
                              onChange={(e) => updateActiveStep({ locale: e.target.value as EmailTemplateLocale })}
                            >
                              {EMAIL_TEMPLATE_LOCALES.map((loc) => (
                                <NativeSelectOption key={loc} value={loc}>
                                  {loc === 'vi' ? 'Tiếng Việt' : 'English'}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          )}
                        </Field>
                      </div>
                    </div>

                    <EmailTemplatePicker
                      locale={activeStep.locale}
                      canLoadOrgTemplates={canApprove}
                      active={active && sheetOpen}
                      resetKey={activeStep.id}
                      getApplyEpoch={() => stepEditEpochRef.current}
                      idPrefix="email-sequence-template-picker"
                      testIdPrefix="email-sequence-template-picker"
                      onApplyTemplate={(seed) => {
                        const cleanSubject = qcLabelEnabled ? stripQcPrefix(seed.subject) : seed.subject;
                        setTemplateLengthWarning(cleanSubject.length > 200 || seed.preheader.length > 200);
                        setStepTemplateGen((g) => g + 1);
                        updateActiveStep({
                          locale: seed.locale,
                          subject: cleanSubject,
                          preheader: seed.preheader,
                          blocks: seed.blocks.length > 0 ? structuredClone(seed.blocks) : [{ type: 'text', text: cleanSubject }],
                        });
                        if (seed.aiDrafted) {
                          setAiDrafted(true);
                        }
                      }}
                    />
                    {templateLengthWarning && <ErrorText>{t('stepLengthWarning')}</ErrorText>}

                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label={t('stepSubjectLabel')}>
                        {(control) => (
                          <Input
                            {...control}
                            required
                            maxLength={200}
                            className="min-h-11"
                            value={activeStep.subject}
                            onFocus={(e) => mergeTrackerRef.current?.('subject', e.currentTarget)}
                            onSelect={(e) => mergeTrackerRef.current?.('subject', e.currentTarget)}
                            onChange={(e) => {
                              stepEditEpochRef.current += 1;
                              mergeTrackerRef.current?.('subject', e.currentTarget);
                              if (e.target.value.length <= 200 && activeStep.preheader.length <= 200) {
                                setTemplateLengthWarning(false);
                              }
                              updateActiveStep({ subject: e.target.value });
                            }}
                            data-testid="email-sequence-step-subject-input"
                          />
                        )}
                      </Field>
                      <Field label={t('stepPreheaderLabel')}>
                        {(control) => (
                          <Input
                            {...control}
                            maxLength={200}
                            className="min-h-11"
                            value={activeStep.preheader}
                            onFocus={(e) => mergeTrackerRef.current?.('preheader', e.currentTarget)}
                            onSelect={(e) => mergeTrackerRef.current?.('preheader', e.currentTarget)}
                            onChange={(e) => {
                              stepEditEpochRef.current += 1;
                              mergeTrackerRef.current?.('preheader', e.currentTarget);
                              if (activeStep.subject.length <= 200 && e.target.value.length <= 200) {
                                setTemplateLengthWarning(false);
                              }
                              updateActiveStep({ preheader: e.target.value });
                            }}
                          />
                        )}
                      </Field>
                    </div>

                    <EmailBlockComposer
                      key={`${activeStep.id}-${stepTemplateGen}`}
                      kind="campaign"
                      locale={activeStep.locale}
                      localizationPack={effectivePack}
                      subject={activeStep.subject}
                      previewSubject={
                        qcLabelEnabled && activeStep.subject.trim()
                          ? `[QC] ${stripQcPrefix(activeStep.subject)}`
                          : activeStep.subject
                      }
                      preheader={activeStep.preheader}
                      blocks={activeStep.blocks}
                      allowedFields={EMAIL_CAMPAIGN_MERGE_FIELDS}
                      aiDrafted={aiDrafted}
                      idPrefix="email-sequence-block"
                      hideHeaderFields
                      mergeTrackerRef={mergeTrackerRef}
                      onSubjectChange={(next) => {
                        stepEditEpochRef.current += 1;
                        updateActiveStep({ subject: next });
                      }}
                      onPreheaderChange={(next) => {
                        stepEditEpochRef.current += 1;
                        updateActiveStep({ preheader: next });
                      }}
                      onBlocksChange={(next) => {
                        stepEditEpochRef.current += 1;
                        updateActiveStep({ blocks: next });
                      }}
                    />

                    <EmailLintChecklist issues={activeStepLint} />

                    <DisclosureCard title={t('previewHeading')}>
                      <div className="space-y-2">
                        <div className="flex justify-end">
                          <SegmentedControl
                            size="sm"
                            value={stepPreviewViewport}
                            onValueChange={setStepPreviewViewport}
                            aria-label={t('previewHeading')}
                          >
                            <SegmentedControlItem value="desktop">{tTemplates('previewDesktop')}</SegmentedControlItem>
                            <SegmentedControlItem value="mobile">{tTemplates('previewMobile')}</SegmentedControlItem>
                          </SegmentedControl>
                        </div>
                        <div className="rounded-md bg-muted/40 p-2">
                          <div
                            className={`mx-auto w-full transition-all ${
                              stepPreviewViewport === 'mobile' ? 'max-w-[375px]' : 'max-w-[600px]'
                            }`}
                          >
                            <iframe
                              aria-label={t('previewHeading')}
                              sandbox=""
                              srcDoc={buildSandboxedStepPreviewHtml(activeStep, { qcLabelEnabled })}
                              className="h-52 w-full rounded-md border border-border bg-card"
                              data-testid="email-sequence-step-preview"
                            />
                          </div>
                        </div>
                      </div>
                    </DisclosureCard>
                  </div>
                )}
              </div>

              {(createMutation.error || updateMutation.error) && (
                <ErrorText>{errorMessage(createMutation.error ?? updateMutation.error)}</ErrorText>
              )}
            </SheetBody>

            <SheetFooter className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => setSheetOpen(false)}>
                {t('cancelButton')}
              </Button>
              <Button
                type="submit"
                className={TOUCH_BUTTON}
                disabled={createMutation.isPending || updateMutation.isPending || !name.trim() || !topicId}
                data-testid="email-sequence-save-button"
              >
                {editingId ? t('saveEditButton') : t('saveCreateButton')}
              </Button>
            </SheetFooter>
          </form>
        </SheetContent>
      </Sheet>
    </div>
  );
}
