// SPDX-License-Identifier: AGPL-3.0-only
// Wave 45D (Slice 147): Bilingual signing invitation presets (VI/EN) with automatic placeholder fill,
// live 375px mobile Email/Zalo preview card, and optional Vy tone polish through the AI budget meter.
import { useMutation } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SIGN_INVITE_DRAFT_TONES,
  type SignInviteDraftInput,
  type SignInviteDraftResult,
  type SignInviteDraftTone,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, orpc } from '../../lib/api.ts';
import { isConfidentialAiDraftRefusal } from '../../lib/sign-expiring-links.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export const SIGN_INVITE_PRESET_IDS = [
  'labor_contract',
  'service_agreement',
  'quote_signoff',
  'nda',
  'company_policy',
] as const;

export type SignInvitePresetId = (typeof SIGN_INVITE_PRESET_IDS)[number];
export type SignInviteLanguage = 'vi' | 'en';
export type SignInvitePreviewChannel = 'email' | 'zalo';

export interface InvitePresetContext {
  docTitle?: string | null | undefined;
  senderCompany?: string | null | undefined;
  deadline?: string | null | undefined;
}

export interface InvitePresetCopy {
  subject: string;
  message: string;
}

interface PresetTemplate {
  subject: string;
  withDeadline: string;
  withoutDeadline: string;
}

const FALLBACK_DOC_TITLE: Record<SignInviteLanguage, string> = {
  vi: 'tài liệu cần ký',
  en: 'the document',
};

const FALLBACK_SENDER_COMPANY: Record<SignInviteLanguage, string> = {
  vi: 'Công ty chúng tôi',
  en: 'Our company',
};

const PRESET_TEMPLATES: Record<SignInviteLanguage, Record<SignInvitePresetId, PresetTemplate>> = {
  vi: {
    labor_contract: {
      subject: 'Mời ký hợp đồng lao động: {docTitle}',
      withDeadline:
        'Chào bạn, {senderCompany} gửi bạn {docTitle}. Nhờ bạn xem kỹ thông tin và ký xác nhận trước ngày {deadline}. Cần trao đổi thêm cứ nhắn lại nhé.',
      withoutDeadline:
        'Chào bạn, {senderCompany} gửi bạn {docTitle}. Nhờ bạn xem kỹ thông tin và ký xác nhận sớm nhé. Cần trao đổi thêm cứ nhắn lại nhé.',
    },
    service_agreement: {
      subject: 'Mời ký hợp đồng dịch vụ: {docTitle}',
      withDeadline:
        'Chào Anh/Chị, {senderCompany} gửi {docTitle} để hai bên ký xác nhận và bắt đầu triển khai. Nhờ Anh/Chị hoàn tất ký trước ngày {deadline}. Cảm ơn Anh/Chị.',
      withoutDeadline:
        'Chào Anh/Chị, {senderCompany} gửi {docTitle} để hai bên ký xác nhận và bắt đầu triển khai. Nhờ Anh/Chị xem và ký sớm giúp bên em. Cảm ơn Anh/Chị.',
    },
    quote_signoff: {
      subject: 'Xác nhận báo giá: {docTitle}',
      withDeadline:
        'Chào Anh/Chị, {senderCompany} gửi {docTitle} theo nội dung đã trao đổi. Anh/Chị vui lòng xem và ký duyệt trước ngày {deadline} để bên em giữ giá và lên lịch thực hiện.',
      withoutDeadline:
        'Chào Anh/Chị, {senderCompany} gửi {docTitle} theo nội dung đã trao đổi. Anh/Chị vui lòng xem và ký duyệt để bên em lên lịch thực hiện nhé.',
    },
    nda: {
      subject: 'Mời ký thỏa thuận bảo mật: {docTitle}',
      withDeadline:
        'Chào Anh/Chị, trước khi trao đổi chi tiết công việc, {senderCompany} gửi {docTitle}. Nhờ Anh/Chị xem và ký trước ngày {deadline}. Trân trọng cảm ơn.',
      withoutDeadline:
        'Chào Anh/Chị, trước khi trao đổi chi tiết công việc, {senderCompany} gửi {docTitle}. Nhờ Anh/Chị xem và ký giúp bên em nhé. Trân trọng cảm ơn.',
    },
    company_policy: {
      subject: 'Xác nhận đọc và đồng ý: {docTitle}',
      withDeadline:
        'Chào bạn, {senderCompany} cập nhật {docTitle}. Bạn vui lòng đọc kỹ và ký xác nhận đã nắm thông tin trước ngày {deadline}. Cảm ơn bạn.',
      withoutDeadline:
        'Chào bạn, {senderCompany} cập nhật {docTitle}. Bạn vui lòng đọc kỹ và ký xác nhận đã nắm thông tin sớm nhé. Cảm ơn bạn.',
    },
  },
  en: {
    labor_contract: {
      subject: 'Please sign your labor contract: {docTitle}',
      withDeadline:
        'Hi, {senderCompany} has shared {docTitle} for your review and signature. Please complete signing by {deadline}. Let us know if you have any questions.',
      withoutDeadline:
        'Hi, {senderCompany} has shared {docTitle} for your review and signature. Please review and sign at your earliest convenience. Let us know if you have any questions.',
    },
    service_agreement: {
      subject: 'Service agreement for signature: {docTitle}',
      withDeadline:
        'Hello, {senderCompany} is sending {docTitle} so we can kick off work together. Please review and sign by {deadline}. Thank you.',
      withoutDeadline:
        'Hello, {senderCompany} is sending {docTitle} so we can kick off work together. Please review and sign when ready. Thank you.',
    },
    quote_signoff: {
      subject: 'Quote sign-off requested: {docTitle}',
      withDeadline:
        'Hello, {senderCompany} has prepared {docTitle} as discussed. Please sign off by {deadline} so we can lock in pricing and schedule delivery.',
      withoutDeadline:
        'Hello, {senderCompany} has prepared {docTitle} as discussed. Please review and sign off so we can schedule delivery.',
    },
    nda: {
      subject: 'NDA for signature: {docTitle}',
      withDeadline:
        'Hello, before sharing project details, {senderCompany} would like to execute {docTitle}. Please review and sign by {deadline}. Thank you.',
      withoutDeadline:
        'Hello, before sharing project details, {senderCompany} would like to execute {docTitle}. Please review and sign when convenient. Thank you.',
    },
    company_policy: {
      subject: 'Policy acknowledgment: {docTitle}',
      withDeadline:
        'Hi, {senderCompany} has updated {docTitle}. Please read through and sign to confirm acknowledgment by {deadline}. Thank you.',
      withoutDeadline:
        'Hi, {senderCompany} has updated {docTitle}. Please read through and sign to confirm acknowledgment. Thank you.',
    },
  },
};

export function formatInviteDeadline(deadline: string | null | undefined, language: SignInviteLanguage): string | null {
  const trimmed = deadline?.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  return new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Ho_Chi_Minh',
  }).format(parsed);
}

export function buildInvitePresetCopy(
  presetId: SignInvitePresetId,
  language: SignInviteLanguage,
  context: InvitePresetContext,
): InvitePresetCopy {
  const template = PRESET_TEMPLATES[language][presetId];
  const docTitle = context.docTitle?.trim() || FALLBACK_DOC_TITLE[language];
  const senderCompany = context.senderCompany?.trim() || FALLBACK_SENDER_COMPANY[language];
  const formattedDeadline = formatInviteDeadline(context.deadline, language);

  const fill = (raw: string): string =>
    raw
      .replaceAll('{docTitle}', docTitle)
      .replaceAll('{senderCompany}', senderCompany)
      .replaceAll('{deadline}', formattedDeadline ?? '');

  return {
    subject: fill(template.subject),
    message: fill(formattedDeadline ? template.withDeadline : template.withoutDeadline),
  };
}

export interface InviteMobilePreviewCardProps {
  subject: string;
  message: string;
  docTitle?: string | null | undefined;
  senderCompany?: string | null | undefined;
  recipientName?: string | null | undefined;
  deadline?: string | null | undefined;
  language?: SignInviteLanguage | undefined;
  channel?: SignInvitePreviewChannel | undefined;
  onChannelChange?: ((channel: SignInvitePreviewChannel) => void) | undefined;
  testIdPrefix?: string | undefined;
}

export function InviteMobilePreviewCard({
  subject,
  message,
  docTitle,
  senderCompany,
  recipientName,
  deadline,
  language,
  channel: controlledChannel,
  onChannelChange,
  testIdPrefix = 'sign-invite-presets',
}: InviteMobilePreviewCardProps) {
  const t = useTranslations('sign.invitePresets');
  const uiLocale: SignInviteLanguage = useLocale() === 'en' ? 'en' : 'vi';
  const effectiveLang: SignInviteLanguage = language ?? uiLocale;
  const [uncontrolledChannel, setUncontrolledChannel] = useState<SignInvitePreviewChannel>('email');

  const channel = controlledChannel ?? uncontrolledChannel;
  const setChannel = (next: SignInvitePreviewChannel) => {
    if (onChannelChange) {
      onChannelChange(next);
    } else {
      setUncontrolledChannel(next);
    }
  };

  const cleanCompany = senderCompany?.trim() || FALLBACK_SENDER_COMPANY[effectiveLang];
  const cleanRecipient = recipientName?.trim() || null;
  const cleanDocTitle = docTitle?.trim() || FALLBACK_DOC_TITLE[effectiveLang];
  const cleanSubject = subject.trim() || cleanDocTitle;
  const cleanMessage = message.trim();
  const formattedDeadline = formatInviteDeadline(deadline, effectiveLang);
  const ctaLabel = effectiveLang === 'en' ? 'Review and sign document' : 'Xem và ký tài liệu';

  return (
    <div
      className="mx-auto w-full max-w-[375px] space-y-2 rounded-xl border border-border bg-card p-3 shadow-xs"
      data-testid={`${testIdPrefix}-mobile-preview`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
        <div className="min-w-0">
          <p className="text-xs font-medium text-foreground">{t('previewHeading')}</p>
          <p className="text-xs text-muted-foreground">{t('previewWidthHint')}</p>
        </div>
        <div className="flex items-center gap-1" role="group" aria-label={t('previewChannelLabel')}>
          <Button
            type="button"
            size="sm"
            variant={channel === 'email' ? 'secondary' : 'ghost'}
            className="min-h-11 px-2.5 text-xs"
            aria-pressed={channel === 'email'}
            onClick={() => setChannel('email')}
            data-testid={`${testIdPrefix}-channel-email`}
          >
            {t('channels.email')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={channel === 'zalo' ? 'secondary' : 'ghost'}
            className="min-h-11 px-2.5 text-xs"
            aria-pressed={channel === 'zalo'}
            onClick={() => setChannel('zalo')}
            data-testid={`${testIdPrefix}-channel-zalo`}
          >
            {t('channels.zalo')}
          </Button>
        </div>
      </div>

      {channel === 'email' ? (
        <div className="space-y-2 rounded-lg border border-border bg-background p-2.5 text-xs" data-testid={`${testIdPrefix}-preview-email`}>
          <div className="space-y-0.5 border-b border-border pb-2">
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              <span className="font-medium text-foreground">{t('previewFromLabel')}:</span> {cleanCompany}
            </p>
            {cleanRecipient ? (
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                <span className="font-medium text-foreground">{t('previewToLabel')}:</span> {cleanRecipient}
              </p>
            ) : null}
            <p className="font-medium text-foreground [overflow-wrap:anywhere]" data-testid={`${testIdPrefix}-preview-subject`}>
              {cleanSubject}
            </p>
          </div>
          <p
            className={cn(
              'whitespace-pre-line text-xs leading-relaxed [overflow-wrap:anywhere]',
              cleanMessage ? 'text-foreground' : 'italic text-muted-foreground',
            )}
            data-testid={`${testIdPrefix}-preview-message`}
          >
            {cleanMessage || t('previewEmptyMessage')}
          </p>
          {formattedDeadline ? (
            <div className="pt-0.5">
              <Badge variant="outline" className="text-xs" data-testid={`${testIdPrefix}-preview-deadline`}>
                {t('previewDeadlineBadge', { deadline: formattedDeadline })}
              </Badge>
            </div>
          ) : null}
          <div className="pt-1">
            <span className="inline-flex min-h-11 w-full items-center justify-center rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground">
              {ctaLabel}
            </span>
          </div>
        </div>
      ) : (
        <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-2.5 text-xs" data-testid={`${testIdPrefix}-preview-zalo`}>
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground [overflow-wrap:anywhere]">{cleanCompany}</span>
            <Badge variant="secondary" className="text-xs">
              {t('channels.zalo')}
            </Badge>
          </div>
          <div className="space-y-1.5 rounded-lg border border-border bg-card p-2.5">
            <p className="font-medium text-foreground [overflow-wrap:anywhere]" data-testid={`${testIdPrefix}-preview-subject`}>
              {cleanSubject}
            </p>
            <p
              className={cn(
                'whitespace-pre-line text-xs leading-relaxed [overflow-wrap:anywhere]',
                cleanMessage ? 'text-foreground' : 'italic text-muted-foreground',
              )}
              data-testid={`${testIdPrefix}-preview-message`}
            >
              {cleanMessage || t('previewEmptyMessage')}
            </p>
            {formattedDeadline ? (
              <p className="text-xs text-muted-foreground" data-testid={`${testIdPrefix}-preview-deadline`}>
                {t('previewDeadlineBadge', { deadline: formattedDeadline })}
              </p>
            ) : null}
            <p className="border-t border-border pt-1.5 font-medium text-primary">{ctaLabel}</p>
          </div>
        </div>
      )}
    </div>
  );
}

export interface InviteMessagePresetsProps {
  envelopeId?: string | undefined;
  docTitle?: string | null | undefined;
  senderCompany?: string | null | undefined;
  deadline?: string | null | undefined;
  recipientName?: string | null | undefined;
  recipientRoleLabel?: string | null | undefined;
  subject: string;
  message: string;
  disabled?: boolean | undefined;
  showVyPolish?: boolean | undefined;
  testIdPrefix?: string | undefined;
  onApply: (copy: InvitePresetCopy) => void;
  onPolishOverride?: ((input: SignInviteDraftInput) => Promise<SignInviteDraftResult>) | undefined;
  initialPolishResult?: SignInviteDraftResult | null | undefined;
}

export function InviteMessagePresets({
  envelopeId,
  docTitle,
  senderCompany,
  deadline,
  recipientName,
  recipientRoleLabel,
  subject,
  message,
  disabled = false,
  showVyPolish = true,
  testIdPrefix = 'sign-invite-presets',
  onApply,
  onPolishOverride,
  initialPolishResult = null,
}: InviteMessagePresetsProps) {
  const t = useTranslations('sign.invitePresets');
  const tComposer = useTranslations('sign.inviteComposer');
  const tExpiring = useTranslations('sign.expiringLinks');
  const uiLocale: SignInviteLanguage = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();

  const [language, setLanguage] = useState<SignInviteLanguage>(uiLocale);
  const [activePreset, setActivePreset] = useState<SignInvitePresetId | null>(null);
  const [channel, setChannel] = useState<SignInvitePreviewChannel>('email');
  const [tone, setTone] = useState<SignInviteDraftTone>('friendly');
  const [polishResult, setPolishResult] = useState<SignInviteDraftResult | null>(initialPolishResult);
  const [polishDismissed, setPolishDismissed] = useState(false);

  const draftOrpc = (
    orpc as {
      sign?: {
        ai?: {
          draft_invite?: typeof orpc.sign.ai.draft_invite;
        };
      };
    } | undefined
  )?.sign?.ai?.draft_invite;

  const notifyPolishError = (err: unknown) => {
    if (isConfidentialAiDraftRefusal(err)) return;
    toast(errorMessage(err), 'error');
  };

  const polishMutation = useMutation(
    onPolishOverride
      ? {
          mutationFn: onPolishOverride,
          onSuccess: (res) => {
            setPolishResult(res);
            setPolishDismissed(false);
          },
          onError: notifyPolishError,
        }
      : draftOrpc
        ? {
            ...draftOrpc.mutationOptions(),
            onSuccess: (res) => {
              setPolishResult(res);
              setPolishDismissed(false);
            },
            onError: notifyPolishError,
          }
        : {
            mutationFn: async (_input: SignInviteDraftInput): Promise<SignInviteDraftResult> => {
              throw new Error('sign.ai.draft_invite unavailable');
            },
          },
  );

  const handleSelectPreset = (presetId: SignInvitePresetId, targetLang: SignInviteLanguage = language) => {
    if (disabled) return;
    setActivePreset(presetId);
    const copy = buildInvitePresetCopy(presetId, targetLang, {
      docTitle,
      senderCompany,
      deadline,
    });
    onApply(copy);
  };

  const handleLanguageChange = (nextLang: SignInviteLanguage) => {
    if (nextLang === language) return;
    setLanguage(nextLang);
    if (activePreset && !disabled) {
      handleSelectPreset(activePreset, nextLang);
    }
  };

  const cleanDocTitle = docTitle?.trim() || undefined;
  const cleanRoleLabel = recipientRoleLabel?.trim() || undefined;
  const cleanRecipientName = recipientName?.trim() || undefined;
  const canPolish = Boolean(envelopeId || cleanDocTitle);

  const handlePolishWithVy = () => {
    if (!canPolish || disabled || polishMutation.isPending) return;
    polishMutation.mutate({
      ...(envelopeId ? { envelopeId } : {}),
      ...(cleanDocTitle ? { docTitle: cleanDocTitle.slice(0, 300) } : {}),
      ...(cleanRoleLabel ? { recipientRoleLabel: cleanRoleLabel.slice(0, 120) } : {}),
      ...(cleanRecipientName ? { recipientName: cleanRecipientName.slice(0, 200) } : {}),
      tone,
      language,
      isReminder: false,
    });
  };

  return (
    <div
      className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
      data-testid={`${testIdPrefix}-section`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs font-medium text-foreground">{t('heading')}</p>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1" role="group" aria-label={t('languageToggleLabel')}>
          <Button
            type="button"
            size="sm"
            variant={language === 'vi' ? 'secondary' : 'outline'}
            className="min-h-11 px-2.5 text-xs"
            disabled={disabled}
            aria-pressed={language === 'vi'}
            onClick={() => handleLanguageChange('vi')}
            data-testid={`${testIdPrefix}-lang-vi`}
          >
            VI
          </Button>
          <Button
            type="button"
            size="sm"
            variant={language === 'en' ? 'secondary' : 'outline'}
            className="min-h-11 px-2.5 text-xs"
            disabled={disabled}
            aria-pressed={language === 'en'}
            onClick={() => handleLanguageChange('en')}
            data-testid={`${testIdPrefix}-lang-en`}
          >
            EN
          </Button>
        </div>
      </div>

      <div
        className="grid grid-cols-1 gap-1.5 sm:grid-cols-2"
        role="group"
        aria-label={t('presetGroupLabel')}
        data-testid={`${testIdPrefix}-list`}
      >
        {SIGN_INVITE_PRESET_IDS.map((presetId) => {
          const isSelected = activePreset === presetId;
          return (
            <Button
              key={presetId}
              type="button"
              size="sm"
              variant={isSelected ? 'default' : 'outline'}
              className="min-h-11 w-full justify-start text-left text-xs whitespace-normal"
              disabled={disabled}
              aria-pressed={isSelected}
              onClick={() => handleSelectPreset(presetId)}
              data-testid={`${testIdPrefix}-item-${presetId}`}
            >
              {t(`presets.${presetId}`)}
            </Button>
          );
        })}
      </div>

      <InviteMobilePreviewCard
        subject={subject}
        message={message}
        docTitle={docTitle}
        senderCompany={senderCompany}
        recipientName={recipientName}
        deadline={deadline}
        language={language}
        channel={channel}
        onChannelChange={setChannel}
        testIdPrefix={testIdPrefix}
      />

      {showVyPolish ? (
        <div className="space-y-2 border-t border-border pt-2.5" data-testid={`${testIdPrefix}-vy-polish-section`}>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
            <div className="min-w-0 flex-1 space-y-1">
              <Label htmlFor={`${idPrefix}-polish-tone`} className="text-xs">
                {t('polishToneLabel')}
              </Label>
              <NativeSelect
                id={`${idPrefix}-polish-tone`}
                className="min-h-11 w-full [&_select]:min-h-11"
                disabled={disabled || polishMutation.isPending}
                value={tone}
                onChange={(e) => setTone(e.target.value as SignInviteDraftTone)}
                data-testid={`${testIdPrefix}-vy-tone-select`}
              >
                {SIGN_INVITE_DRAFT_TONES.map((toneKey) => (
                  <NativeSelectOption key={toneKey} value={toneKey}>
                    {tComposer(`tones.${toneKey}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <AiActionButton
              aiModule="sign"
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0 gap-1.5"
              disabled={disabled || !canPolish || polishMutation.isPending}
              loading={polishMutation.isPending}
              onClick={handlePolishWithVy}
              data-testid={`${testIdPrefix}-vy-polish-btn`}
            >
              <NavIcon name="appAi" className="text-proposal" />
              <span>{polishMutation.isPending ? t('polishingButton') : t('polishButton')}</span>
            </AiActionButton>
          </div>
          <p className="text-xs text-muted-foreground">{t('polishOfflineHint')}</p>

          <div role="status" aria-live="polite">
            {isConfidentialAiDraftRefusal(polishMutation.error) ? (
              <p className="text-xs text-muted-foreground" data-testid={`${testIdPrefix}-vy-confidential`}>
                {tExpiring('confidentialNote')}
              </p>
            ) : null}
          </div>
          {polishMutation.error && !isConfidentialAiDraftRefusal(polishMutation.error) ? (
            <ErrorText>{errorMessage(polishMutation.error)}</ErrorText>
          ) : null}

          {polishResult && !polishDismissed ? (
            <ProposalSurface
              proposed
              className="space-y-2 p-2.5"
              data-testid={`${testIdPrefix}-vy-proposal`}
            >
              <CoworkerAttribution
                coworker="gm"
                title={t('polishProposalTitle')}
                badgeLabel={polishResult.ai === 'used' ? tComposer('proposedBadge') : tComposer(`statuses.${polishResult.ai}`)}
                badgeVariant={polishResult.ai === 'used' ? 'proposal' : 'secondary'}
                tag={polishResult.ai === 'used' ? 'ai' : 'rule'}
                source={t('polishAdvisoryHint')}
              />
              {polishResult.ai !== 'used' ? (
                <Badge variant="outline" data-testid={`${testIdPrefix}-vy-status-badge`}>
                  {tComposer(`statusNotices.${polishResult.ai}`)}
                </Badge>
              ) : null}
              <div className="space-y-1.5 rounded-md border border-border bg-card p-2 text-xs">
                <p className="font-medium text-foreground [overflow-wrap:anywhere]" data-testid={`${testIdPrefix}-vy-subject`}>
                  {polishResult.subject}
                </p>
                <p className="whitespace-pre-line text-foreground [overflow-wrap:anywhere]" data-testid={`${testIdPrefix}-vy-message`}>
                  {polishResult.message}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11"
                  disabled={disabled}
                  onClick={() => {
                    onApply({ subject: polishResult.subject, message: polishResult.message });
                    toast(t('polishAppliedToast'));
                  }}
                  data-testid={`${testIdPrefix}-vy-apply-btn`}
                >
                  {tComposer('applyButton')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-h-11"
                  onClick={() => setPolishDismissed(true)}
                  data-testid={`${testIdPrefix}-vy-dismiss-btn`}
                >
                  {tComposer('dismissButton')}
                </Button>
              </div>
            </ProposalSurface>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
