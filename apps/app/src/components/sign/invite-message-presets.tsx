// SPDX-License-Identifier: AGPL-3.0-only
// Wave 45D (Slice 147): Bilingual signing invitation presets (VI/EN) with automatic placeholder fill
// and a live 375px mobile Email/Zalo preview card. Works 100% with AI off; pairs with VyInviteComposer below.
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { COWORKER_ROSTER } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { fitSignZaloPreviewDraft } from '../../lib/sign-zalo-handoff.ts';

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

// Matches queueSignInviteEmail's oneLine(input.subject, 200) cap and stays well within the 300-char contract limit.
export const INVITE_SUBJECT_MAX_CHARS = 200;

const ZALO_PREVIEW_PLACEHOLDER_URL = 'https://ludy.vn/-/sign#link';
const ZALO_PREVIEW_WORST_CASE_URL = `https://ludy.vn/-/sign#${'a'.repeat(64)}`;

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
  subjectPrefix: string;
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
      subjectPrefix: 'Mời ký hợp đồng lao động: ',
      withDeadline:
        'Chào bạn, {senderCompany} gửi bạn {docTitle}. Nhờ bạn xem kỹ thông tin và ký xác nhận trước ngày {deadline}. Cần trao đổi thêm cứ nhắn lại nhé.',
      withoutDeadline:
        'Chào bạn, {senderCompany} gửi bạn {docTitle}. Nhờ bạn xem kỹ thông tin và ký xác nhận sớm nhé. Cần trao đổi thêm cứ nhắn lại nhé.',
    },
    service_agreement: {
      subjectPrefix: 'Mời ký hợp đồng dịch vụ: ',
      withDeadline:
        'Chào Anh/Chị, {senderCompany} gửi {docTitle} để hai bên ký xác nhận và bắt đầu triển khai. Nhờ Anh/Chị hoàn tất ký trước ngày {deadline}. Cảm ơn Anh/Chị.',
      withoutDeadline:
        'Chào Anh/Chị, {senderCompany} gửi {docTitle} để hai bên ký xác nhận và bắt đầu triển khai. Nhờ Anh/Chị xem và ký sớm giúp bên em. Cảm ơn Anh/Chị.',
    },
    quote_signoff: {
      subjectPrefix: 'Xác nhận báo giá: ',
      withDeadline:
        'Chào Anh/Chị, {senderCompany} gửi {docTitle} theo nội dung đã trao đổi. Anh/Chị vui lòng xem và ký duyệt trước ngày {deadline} để bên em giữ giá và lên lịch thực hiện.',
      withoutDeadline:
        'Chào Anh/Chị, {senderCompany} gửi {docTitle} theo nội dung đã trao đổi. Anh/Chị vui lòng xem và ký duyệt để bên em lên lịch thực hiện nhé.',
    },
    nda: {
      subjectPrefix: 'Mời ký thỏa thuận bảo mật: ',
      withDeadline:
        'Chào Anh/Chị, trước khi trao đổi chi tiết công việc, {senderCompany} gửi {docTitle}. Nhờ Anh/Chị xem và ký trước ngày {deadline}. Trân trọng cảm ơn.',
      withoutDeadline:
        'Chào Anh/Chị, trước khi trao đổi chi tiết công việc, {senderCompany} gửi {docTitle}. Nhờ Anh/Chị xem và ký giúp bên em nhé. Trân trọng cảm ơn.',
    },
    company_policy: {
      subjectPrefix: 'Xác nhận đọc và đồng ý: ',
      withDeadline:
        'Chào bạn, {senderCompany} cập nhật {docTitle}. Bạn vui lòng đọc kỹ và ký xác nhận đã nắm thông tin trước ngày {deadline}. Cảm ơn bạn.',
      withoutDeadline:
        'Chào bạn, {senderCompany} cập nhật {docTitle}. Bạn vui lòng đọc kỹ và ký xác nhận đã nắm thông tin sớm nhé. Cảm ơn bạn.',
    },
  },
  en: {
    labor_contract: {
      subjectPrefix: 'Please sign your labor contract: ',
      withDeadline:
        'Hi, {senderCompany} has shared {docTitle} for your review and signature. Please complete signing by {deadline}. Let us know if you have any questions.',
      withoutDeadline:
        'Hi, {senderCompany} has shared {docTitle} for your review and signature. Please review and sign at your earliest convenience. Let us know if you have any questions.',
    },
    service_agreement: {
      subjectPrefix: 'Service agreement for signature: ',
      withDeadline:
        'Hello, {senderCompany} is sending {docTitle} so we can kick off work together. Please review and sign by {deadline}. Thank you.',
      withoutDeadline:
        'Hello, {senderCompany} is sending {docTitle} so we can kick off work together. Please review and sign when ready. Thank you.',
    },
    quote_signoff: {
      subjectPrefix: 'Quote sign-off requested: ',
      withDeadline:
        'Hello, {senderCompany} has prepared {docTitle} as discussed. Please sign off by {deadline} so we can lock in pricing and schedule delivery.',
      withoutDeadline:
        'Hello, {senderCompany} has prepared {docTitle} as discussed. Please review and sign off so we can schedule delivery.',
    },
    nda: {
      subjectPrefix: 'NDA for signature: ',
      withDeadline:
        'Hello, before sharing project details, {senderCompany} would like to execute {docTitle}. Please review and sign by {deadline}. Thank you.',
      withoutDeadline:
        'Hello, before sharing project details, {senderCompany} would like to execute {docTitle}. Please review and sign when convenient. Thank you.',
    },
    company_policy: {
      subjectPrefix: 'Policy acknowledgment: ',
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

function clampSubject(prefix: string, docTitle: string): string {
  const singleLineTitle = docTitle.replaceAll(/\s+/g, ' ').trim();
  const maxTitleLen = Math.max(1, INVITE_SUBJECT_MAX_CHARS - prefix.length);
  const clippedTitle =
    singleLineTitle.length > maxTitleLen
      ? `${singleLineTitle.slice(0, Math.max(1, maxTitleLen - 3)).trimEnd()}...`
      : singleLineTitle;
  return `${prefix}${clippedTitle}`.slice(0, INVITE_SUBJECT_MAX_CHARS);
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

  // Use function replacers so literal `$` sequences (e.g. `$$`, `$&`) in company or document names are preserved verbatim.
  const fill = (raw: string): string =>
    raw
      .replaceAll('{docTitle}', () => docTitle)
      .replaceAll('{senderCompany}', () => senderCompany)
      .replaceAll('{deadline}', () => formattedDeadline ?? '');

  return {
    subject: clampSubject(template.subjectPrefix, docTitle),
    message: fill(formattedDeadline ? template.withDeadline : template.withoutDeadline),
  };
}

export function formatInviteDeadlineDateTime(deadline: string | null | undefined, language: SignInviteLanguage): string | null {
  const trimmed = deadline?.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return trimmed;
  return new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Ho_Chi_Minh',
  }).format(parsed);
}

export interface InviteMobilePreviewCardProps {
  subject: string;
  message: string;
  docTitle?: string | null | undefined;
  senderCompany?: string | null | undefined;
  recipientName?: string | null | undefined;
  signerRole?: 'signer' | 'approver' | 'cc' | undefined;
  requireEmailOtp?: boolean | undefined;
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
  signerRole,
  requireEmailOtp = false,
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
  const defaultPrefix = signerRole === 'approver' ? 'Moi duyet' : 'Moi ky';
  const cleanSubject = subject.trim().slice(0, INVITE_SUBJECT_MAX_CHARS) || `${defaultPrefix}: ${cleanDocTitle}`;
  // Matches renderSignInviteMail's oneLine(effectiveMessage, 1000) normalization for email delivery.
  const rawMessage = message.trim();
  const emailMessage = rawMessage ? rawMessage.replaceAll(/\s+/g, ' ').slice(0, 1000) : '';
  const formattedDeadline = formatInviteDeadline(deadline, effectiveLang);
  const formattedZaloDeadline = formatInviteDeadlineDateTime(deadline, uiLocale);
  // Matches renderSignInviteMail's actual CTA button label by signer role.
  const ctaLabel = signerRole === 'approver' ? 'Xem va phe duyet tai lieu' : 'Xem va ky tai lieu';

  // Build the Zalo OA draft using the same budget-fitting helper and inputs as SignZaloHandoffPanel.
  const zaloPreview = fitSignZaloPreviewDraft({
    envelopeTitle: cleanDocTitle,
    signerName: cleanRecipient ?? '',
    placeholderUrl: ZALO_PREVIEW_PLACEHOLDER_URL,
    worstCaseUrl: ZALO_PREVIEW_WORST_CASE_URL,
    requireEmailOtp,
    expiresAtText: formattedZaloDeadline,
    customNote: rawMessage || null,
  });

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
              emailMessage ? 'text-foreground' : 'italic text-muted-foreground',
            )}
            data-testid={`${testIdPrefix}-preview-message`}
          >
            {emailMessage || t('previewEmptyMessage')}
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
            <p
              className="whitespace-pre-line text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]"
              data-testid={`${testIdPrefix}-preview-message`}
            >
              {zaloPreview.text}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

export interface InviteMessagePresetsProps {
  docTitle?: string | null | undefined;
  senderCompany?: string | null | undefined;
  deadline?: string | null | undefined;
  recipientName?: string | null | undefined;
  signerRole?: 'signer' | 'approver' | 'cc' | undefined;
  requireEmailOtp?: boolean | undefined;
  subject: string;
  message: string;
  disabled?: boolean | undefined;
  testIdPrefix?: string | undefined;
  onApply: (copy: InvitePresetCopy) => void;
}

export function InviteMessagePresets({
  docTitle,
  senderCompany,
  deadline,
  recipientName,
  signerRole,
  requireEmailOtp = false,
  subject,
  message,
  disabled = false,
  testIdPrefix = 'sign-invite-presets',
  onApply,
}: InviteMessagePresetsProps) {
  const t = useTranslations('sign.invitePresets');
  const uiLocale: SignInviteLanguage = useLocale() === 'en' ? 'en' : 'vi';

  const [language, setLanguage] = useState<SignInviteLanguage>(uiLocale);
  const [activePreset, setActivePreset] = useState<SignInvitePresetId | null>(null);
  const [lastAppliedCopy, setLastAppliedCopy] = useState<InvitePresetCopy | null>(null);
  const [channel, setChannel] = useState<SignInvitePreviewChannel>('email');

  const isUneditedPreset =
    activePreset !== null &&
    lastAppliedCopy !== null &&
    subject === lastAppliedCopy.subject &&
    message === lastAppliedCopy.message;

  const applyPreset = (presetId: SignInvitePresetId, targetLang: SignInviteLanguage = language) => {
    if (disabled) return;
    const copy = buildInvitePresetCopy(presetId, targetLang, {
      docTitle,
      senderCompany,
      deadline,
    });
    setActivePreset(presetId);
    setLastAppliedCopy(copy);
    onApply(copy);
  };

  const handleLanguageChange = (nextLang: SignInviteLanguage) => {
    if (nextLang === language) return;
    setLanguage(nextLang);
    // Only re-apply when the user has not edited the preset copy, so manual or Vy edits are never overwritten.
    if (isUneditedPreset && activePreset && !disabled) {
      applyPreset(activePreset, nextLang);
    }
  };

  // Keep unedited preset copy in sync when the sender changes or clears the expiry deadline, title, or org name.
  useEffect(() => {
    if (!isUneditedPreset || !activePreset || disabled) return;
    const refreshed = buildInvitePresetCopy(activePreset, language, {
      docTitle,
      senderCompany,
      deadline,
    });
    if (refreshed.subject !== subject || refreshed.message !== message) {
      setLastAppliedCopy(refreshed);
      onApply(refreshed);
    }
  }, [activePreset, deadline, disabled, docTitle, isUneditedPreset, language, message, onApply, senderCompany, subject]);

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
              onClick={() => applyPreset(presetId)}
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
        signerRole={signerRole}
        requireEmailOtp={requireEmailOtp}
        deadline={deadline}
        language={language}
        channel={channel}
        onChannelChange={setChannel}
        testIdPrefix={testIdPrefix}
      />

      <p className="text-xs text-muted-foreground" data-testid={`${testIdPrefix}-ai-off-hint`}>
        {t('polishOfflineHint', { gm: COWORKER_ROSTER.gm })}
      </p>
    </div>
  );
}
