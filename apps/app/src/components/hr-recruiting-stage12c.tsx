// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 12C (S12-3, #6672): 1-click candidate recruiting email delivery drawer/panel inside /hr/recruiting.
// Uses Email E1-E4 transport, optional verified 1-time booking link (never invents tokens),
// metered Ly placeholder-only draft button with live preview before explicit human Send click, and delivery status badges.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_CANDIDATE_EMAIL_TEMPLATE_KINDS,
  type HrCandidateEmailDeliveryView,
  type HrCandidateEmailDraftResult,
  type HrCandidateEmailSendResult,
  type HrCandidateEmailStatus,
  type HrCandidateEmailTemplateKind,
  type HrCandidateView,
  type HrOpeningView,
} from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';

const refreshHr = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

export function defaultCandidateEmailTemplateKind(stage: HrCandidateView['stage']): HrCandidateEmailTemplateKind {
  if (stage === 'rejected') return 'rejection_thankyou';
  if (stage === 'offer') return 'offer_letter';
  return 'interview_invite';
}

export function buildCandidateEmailFallbackDraft(args: {
  templateKind: HrCandidateEmailTemplateKind;
  lang: 'vi' | 'en';
  candidateName: string;
  roleTitle: string;
  includeBookingLink: boolean;
}): { subject: string; body: string } {
  const { templateKind, lang, candidateName, roleTitle, includeBookingLink } = args;
  if (templateKind === 'interview_invite') {
    if (lang === 'en') {
      const bookingLine = includeBookingLink
        ? '\n\nPlease choose an interview slot that works best for you using the link below:\n{{booking_link}}'
        : '';
      return {
        subject: `Interview invitation for ${roleTitle}`,
        body:
          `Dear ${candidateName},\n\n` +
          `Thank you for applying for the ${roleTitle} position. We would love to invite you to an interview to discuss your background and the role.` +
          bookingLine +
          '\n\nPlease reply to this email if you need any assistance.\n\nBest regards,\nHiring Team',
      };
    }
    const bookingLine = includeBookingLink
      ? '\n\nBạn vui lòng chọn khung giờ phỏng vấn phù hợp tại liên kết sau:\n{{booking_link}}'
      : '';
    return {
      subject: `Thư mời phỏng vấn vị trí ${roleTitle}`,
      body:
        `Chào ${candidateName},\n\n` +
        `Cảm ơn bạn đã ứng tuyển vị trí ${roleTitle}. Bộ phận Tuyển dụng trân trọng mời bạn tham gia buổi phỏng vấn trao đổi chi tiết hơn về công việc và kinh nghiệm của bạn.` +
        bookingLine +
        '\n\nNếu cần hỗ trợ điều chỉnh lịch hẹn, bạn vui lòng phản hồi trực tiếp email này.\n\nTrân trọng,\nBộ phận Tuyển dụng',
    };
  }
  if (templateKind === 'rejection_thankyou') {
    if (lang === 'en') {
      return {
        subject: `Thank you for applying for ${roleTitle}`,
        body:
          `Dear ${candidateName},\n\n` +
          `Thank you very much for taking the time to apply for the ${roleTitle} role. After careful consideration, we regret to share that we will not be moving forward with your application at this time.\n\n` +
          'We truly appreciate your interest and hope our paths cross again for future opportunities.\n\nBest regards,\nHiring Team',
      };
    }
    return {
      subject: `Cảm ơn bạn đã ứng tuyển vị trí ${roleTitle}`,
      body:
        `Chào ${candidateName},\n\n` +
        `Trân trọng cảm ơn bạn đã dành thời gian tìm hiểu và ứng tuyển vị trí ${roleTitle}. Sau khi cân nhắc kỹ lưỡng giữa nhiều hồ sơ, chúng tôi rất tiếc chưa thể đồng hành cùng bạn trong đợt tuyển dụng lần này.\n\n` +
        'Chúng tôi đánh giá cao năng lực của bạn và hy vọng sẽ có cơ hội hợp tác ở những vị trí phù hợp hơn trong tương lai.\n\nTrân trọng,\nBộ phận Tuyển dụng',
    };
  }
  if (lang === 'en') {
    return {
      subject: `Job offer for ${roleTitle}`,
      body:
        `Dear ${candidateName},\n\n` +
        `Congratulations! We are delighted to extend an offer for you to join our team as ${roleTitle}.\n\n` +
        'Our HR team has prepared your offer details and will walk you through the terms and planned start date. Please reply to confirm receipt.\n\nBest regards,\nHiring Team',
    };
  }
  return {
    subject: `Thư mời nhận việc vị trí ${roleTitle}`,
    body:
      `Chào ${candidateName},\n\n` +
      `Chúc mừng bạn đã vượt qua vòng phỏng vấn! Chúng tôi trân trọng gửi lời mời bạn gia nhập đội ngũ ở vị trí ${roleTitle}.\n\n` +
      'Bộ phận Nhân sự đã chuẩn bị thư mời nhận việc và sẽ trao đổi cụ thể với bạn về các điều khoản cũng như ngày bắt đầu dự kiến.\n\nTrân trọng,\nBộ phận Tuyển dụng',
  };
}

export function candidateEmailStatusVariant(
  status: HrCandidateEmailStatus,
): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'sent' || status === 'delivered') return 'default';
  if (status === 'bounced' || status === 'suppressed' || status === 'failed') return 'destructive';
  return 'secondary';
}

export function renderLiveEmailBodyPreview(args: {
  body: string;
  bookingUrl: string;
  includeBookingLink: boolean;
  templateKind: HrCandidateEmailTemplateKind;
  bookingMissingHint: string;
}): string {
  const trimmedBody = args.body.trim();
  const trimmedBooking = args.bookingUrl.trim();
  if (args.templateKind !== 'interview_invite' || !args.includeBookingLink) {
    return trimmedBody.replaceAll('{{booking_link}}', '').replace(/\n{3,}/g, '\n\n').trim();
  }
  const linkLabel = trimmedBooking || args.bookingMissingHint;
  if (trimmedBody.includes('{{booking_link}}')) {
    return trimmedBody.replaceAll('{{booking_link}}', linkLabel);
  }
  return trimmedBooking && !trimmedBody.includes(trimmedBooking)
    ? `${trimmedBody}\n\n${linkLabel}`
    : trimmedBody;
}

export function CandidateEmailPanel({
  candidate,
  opening,
  latestBookingPath,
  initialOpen = false,
}: {
  candidate: HrCandidateView;
  opening?: HrOpeningView | null | undefined;
  latestBookingPath?: string | null | undefined;
  initialOpen?: boolean;
}) {
  const t = useTranslations('hrRecruiting.stage12c.email');
  const tRecruit = useTranslations('hrRecruiting');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const f = useFormat();

  const defaultLang: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const roleTitle = opening?.title ?? candidate.openingTitle ?? (defaultLang === 'en' ? 'Open role' : 'Vị trí ứng tuyển');
  const initialTemplate = defaultCandidateEmailTemplateKind(candidate.stage);
  const initialFallback = buildCandidateEmailFallbackDraft({
    templateKind: initialTemplate,
    lang: defaultLang,
    candidateName: candidate.displayName,
    roleTitle,
    includeBookingLink: Boolean(latestBookingPath),
  });

  const [open, setOpen] = useState(initialOpen);
  const [templateKind, setTemplateKind] = useState<HrCandidateEmailTemplateKind>(initialTemplate);
  const [lang, setLang] = useState<'vi' | 'en'>(defaultLang);
  const [includeBookingLink, setIncludeBookingLink] = useState(Boolean(latestBookingPath));
  const [bookingUrl, setBookingUrl] = useState(latestBookingPath ?? '');
  const [subject, setSubject] = useState(initialFallback.subject);
  const [body, setBody] = useState(initialFallback.body);
  const [draftMeta, setDraftMeta] = useState<HrCandidateEmailDraftResult | null>(null);
  const [sentNotice, setSentNotice] = useState<HrCandidateEmailSendResult | null>(null);
  const prevCandidateIdRef = useRef(candidate.id);

  useEffect(() => {
    if (prevCandidateIdRef.current === candidate.id) return;
    prevCandidateIdRef.current = candidate.id;
    const nextTemplate = defaultCandidateEmailTemplateKind(candidate.stage);
    const nextFallback = buildCandidateEmailFallbackDraft({
      templateKind: nextTemplate,
      lang: defaultLang,
      candidateName: candidate.displayName,
      roleTitle,
      includeBookingLink: Boolean(latestBookingPath),
    });
    setOpen(initialOpen);
    setTemplateKind(nextTemplate);
    setLang(defaultLang);
    setIncludeBookingLink(Boolean(latestBookingPath));
    setBookingUrl(latestBookingPath ?? '');
    setSubject(nextFallback.subject);
    setBody(nextFallback.body);
    setDraftMeta(null);
    setSentNotice(null);
  }, [candidate.id, candidate.stage, candidate.displayName, defaultLang, roleTitle, latestBookingPath, initialOpen]);

  useEffect(() => {
    if (latestBookingPath) {
      setBookingUrl(latestBookingPath);
      if (templateKind === 'interview_invite') {
        setIncludeBookingLink(true);
        setBody((prev) => {
          if (prev.includes('{{booking_link}}') || prev.includes('/-/interview#')) return prev;
          const bookingLine =
            lang === 'en'
              ? 'Please choose an interview slot that works best for you using the link below:\n{{booking_link}}'
              : 'Bạn vui lòng chọn khung giờ phỏng vấn phù hợp tại liên kết sau:\n{{booking_link}}';
          return prev.trim() ? `${prev.trim()}\n\n${bookingLine}` : bookingLine;
        });
      }
    }
  }, [latestBookingPath, templateKind, lang]);

  const deliveriesQuery = useQuery({
    ...orpc.hr.recruiting.email.list.queryOptions({
      input: { candidateId: candidate.id, limit: 50 },
    }),
  });

  const applyTemplateDefaults = (
    nextTemplate: HrCandidateEmailTemplateKind,
    nextLang: 'vi' | 'en',
    nextIncludeBooking: boolean,
  ) => {
    const nextDraft = buildCandidateEmailFallbackDraft({
      templateKind: nextTemplate,
      lang: nextLang,
      candidateName: candidate.displayName,
      roleTitle,
      includeBookingLink: nextTemplate === 'interview_invite' && nextIncludeBooking,
    });
    setSubject(nextDraft.subject);
    setBody(nextDraft.body);
    setDraftMeta(null);
  };

  const draftWithLy = useMutation({
    mutationFn: () =>
      client.hr.recruiting.email.draft({
        candidateId: candidate.id,
        templateKind,
        includeBookingLink: templateKind === 'interview_invite' && includeBookingLink,
        ...(templateKind === 'interview_invite' && includeBookingLink && bookingUrl.trim()
          ? { bookingUrl: bookingUrl.trim() }
          : {}),
        lang,
        withAi: true,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setDraftMeta(res);
      setSubject(res.subjectPreview);
      setBody(res.bodyPreview);
      toast(tRecruit('toast.emailDraftReady'), 'success');
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tRecruit('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const sendEmail = useMutation({
    mutationFn: () =>
      client.hr.recruiting.email.send({
        candidateId: candidate.id,
        templateKind,
        subject: subject.trim(),
        body: body.trim(),
        includeBookingLink: templateKind === 'interview_invite' && includeBookingLink,
        ...(templateKind === 'interview_invite' && includeBookingLink && bookingUrl.trim()
          ? { bookingUrl: bookingUrl.trim() }
          : {}),
        lang,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setSentNotice(res);
      toast(t('sentNotice', { status: t(`statuses.${res.status}`) }), 'success');
      await refreshHr();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tRecruit('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const deliveries: HrCandidateEmailDeliveryView[] = deliveriesQuery.data ?? [];
  const hasCandidateEmail = Boolean(candidate.email && candidate.email.trim().length > 0);
  const canCompose = candidate.erasedAt === null && hasCandidateEmail;
  const canSend =
    canCompose &&
    subject.trim().length > 0 &&
    body.trim().length > 0 &&
    !sendEmail.isPending;

  const livePreviewBody = renderLiveEmailBodyPreview({
    body,
    bookingUrl,
    includeBookingLink,
    templateKind,
    bookingMissingHint: t('bookingLinkPlaceholderNote'),
  });

  return (
    <section className="mt-4 border-t border-border pt-4" data-testid="hr-candidate-email-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
            {deliveries.length > 0 && (
              <Badge variant="secondary" data-testid="hr-candidate-email-count">
                {t('deliveryCount', { count: String(deliveries.length) })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        {candidate.erasedAt === null && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            data-testid="hr-candidate-email-toggle"
          >
            {open ? t('closeDrawer') : t('openDrawer')}
          </Button>
        )}
      </div>

      {open && candidate.erasedAt === null && (
        <div className="mt-3 space-y-3 rounded-md bg-muted/30 p-3" data-testid="hr-candidate-email-drawer">
          {!hasCandidateEmail && (
            <Alert data-testid="hr-candidate-email-missing">{t('missingCandidateEmail')}</Alert>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`ce-tpl-${candidate.id}`}>{t('templateLabel')}</Label>
              <NativeSelect
                id={`ce-tpl-${candidate.id}`}
                className="min-h-11"
                value={templateKind}
                onChange={(e) => {
                  const next = e.target.value as HrCandidateEmailTemplateKind;
                  setTemplateKind(next);
                  const nextInclude = next === 'interview_invite' ? includeBookingLink : false;
                  setIncludeBookingLink(nextInclude);
                  applyTemplateDefaults(next, lang, nextInclude);
                }}
                data-testid="hr-candidate-email-template"
              >
                {HR_CANDIDATE_EMAIL_TEMPLATE_KINDS.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {t(`templates.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`ce-lang-${candidate.id}`}>{t('languageLabel')}</Label>
              <NativeSelect
                id={`ce-lang-${candidate.id}`}
                className="min-h-11"
                value={lang}
                onChange={(e) => {
                  const nextLang = e.target.value === 'en' ? 'en' : 'vi';
                  setLang(nextLang);
                  applyTemplateDefaults(templateKind, nextLang, includeBookingLink);
                }}
                data-testid="hr-candidate-email-lang"
              >
                <NativeSelectOption value="vi">{t('languages.vi')}</NativeSelectOption>
                <NativeSelectOption value="en">{t('languages.en')}</NativeSelectOption>
              </NativeSelect>
            </div>
          </div>

          {templateKind === 'interview_invite' && (
            <div className="space-y-2 rounded-md bg-background/60 p-2.5">
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={includeBookingLink}
                  onCheckedChange={(checked) => {
                    const next = Boolean(checked);
                    setIncludeBookingLink(next);
                    applyTemplateDefaults(templateKind, lang, next);
                  }}
                  data-testid="hr-candidate-email-include-booking"
                />
                <span>{t('includeBookingLinkLabel')}</span>
              </label>
              {includeBookingLink && (
                <div className="space-y-1">
                  <Label htmlFor={`ce-booking-${candidate.id}`}>{t('bookingUrlLabel')}</Label>
                  <Input
                    id={`ce-booking-${candidate.id}`}
                    className="min-h-11 font-mono text-xs"
                    value={bookingUrl}
                    onChange={(e) => setBookingUrl(e.target.value)}
                    placeholder={t('bookingUrlPlaceholder')}
                    data-testid="hr-candidate-email-booking-url"
                  />
                  <p className="text-xs text-muted-foreground">{t('bookingUrlHint')}</p>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="min-h-11"
              disabled={draftWithLy.isPending}
              loading={draftWithLy.isPending}
              onClick={() => draftWithLy.mutate()}
              data-testid="hr-candidate-email-ly-draft"
            >
              {t('lyDraftButton')}
            </Button>
            {draftMeta && (
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={draftMeta.ai.ok ? 'default' : 'secondary'} data-testid="hr-candidate-email-ai-badge">
                  {t(`aiReasons.${draftMeta.ai.reason}`)}
                </Badge>
                <Badge variant="outline">{t('humanApprovalBadge')}</Badge>
              </div>
            )}
          </div>
          {draftWithLy.error && <ErrorText>{errorMessage(draftWithLy.error)}</ErrorText>}

          <div className="space-y-1">
            <Label htmlFor={`ce-subject-${candidate.id}`}>{t('subjectLabel')}</Label>
            <Input
              id={`ce-subject-${candidate.id}`}
              className="min-h-11"
              maxLength={200}
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              data-testid="hr-candidate-email-subject"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`ce-body-${candidate.id}`}>{t('bodyLabel')}</Label>
            <Textarea
              id={`ce-body-${candidate.id}`}
              rows={6}
              maxLength={8000}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              data-testid="hr-candidate-email-body"
            />
          </div>

          <div
            className="min-w-0 space-y-1.5 rounded-md bg-background/60 p-3 text-xs"
            data-testid="hr-candidate-email-preview"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">{t('previewTitle')}</span>
              <span className="text-muted-foreground">
                {t('previewRecipient', { email: candidate.email ?? '-' })}
              </span>
            </div>
            <p className="font-medium break-words text-foreground">{subject.trim() || '-'}</p>
            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-muted-foreground" data-testid="hr-candidate-email-preview-body">
              {livePreviewBody || '-'}
            </p>
          </div>

          {sendEmail.error && <ErrorText>{errorMessage(sendEmail.error)}</ErrorText>}
          {sentNotice && (
            <Alert data-testid="hr-candidate-email-sent-alert">
              {t('sentNotice', { status: t(`statuses.${sentNotice.status}`) })}
            </Alert>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">{t('humanConfirmNotice')}</p>
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              disabled={!canSend}
              loading={sendEmail.isPending}
              onClick={() => sendEmail.mutate()}
              data-testid="hr-candidate-email-send"
            >
              {t('sendButton')}
            </Button>
          </div>
        </div>
      )}

      {deliveriesQuery.error && <ErrorText>{errorMessage(deliveriesQuery.error)}</ErrorText>}
      {open && deliveriesQuery.isPending && !deliveriesQuery.error && (
        <div
          className="mt-3 space-y-2 rounded-md bg-muted/30 p-2.5"
          aria-busy="true"
          data-testid="hr-candidate-email-log-skeleton"
        >
          <span className="sr-only">{tCommon('loading')}</span>
          <Skeleton className="h-4 w-36" />
          <Skeleton className="h-3.5 w-60 max-w-full" />
        </div>
      )}
      {deliveries.length > 0 && (
        <ul className="mt-3 divide-y divide-border rounded-md bg-muted/30" data-testid="hr-candidate-email-log">
          {deliveries.map((item) => (
            <li
              key={item.id}
              className="p-2.5 text-xs"
              data-testid="hr-candidate-email-log-item"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline">{t(`templates.${item.templateKind}`)}</Badge>
                  <Badge
                    variant={candidateEmailStatusVariant(item.status)}
                    data-testid="hr-candidate-email-status-badge"
                  >
                    {t(`statuses.${item.status}`)}
                  </Badge>
                  {item.includeBookingLink && (
                    <Badge variant="secondary">{t('bookingAttachedBadge')}</Badge>
                  )}
                </div>
                <span className="text-muted-foreground">
                  {item.sentAt ? f.dateTime(item.sentAt) : f.dateTime(item.createdAt)}
                </span>
              </div>
              {item.erasedAt !== null ? (
                <p className="mt-1 text-muted-foreground">{t('erasedLogHint')}</p>
              ) : (
                <>
                  <p className="mt-1 font-medium text-foreground">{item.subject ?? '-'}</p>
                  <p className="text-muted-foreground">
                    {t('recipientLabel', { email: item.recipientEmail ?? '-' })}
                  </p>
                  {item.failureReason && (
                    <p className="mt-0.5 font-mono text-destructive">{item.failureReason}</p>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
