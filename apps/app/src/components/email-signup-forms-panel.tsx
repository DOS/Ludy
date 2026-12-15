// SPDX-License-Identifier: AGPL-3.0-only
// Embeddable website email signup forms panel (#8946):
// - Manages hosted & embeddable Decree 91 signup forms with origin-locked CSP settings
// - Customization controls (accent preset, button label, optional phone/company fields, HTTPS redirect URL)
// - Live sandboxed preview (sandbox="") and 1-click copyable <iframe> snippet
// - Optional marketing coworker headline & CTA suggestion (tainted draft, human reviews/saves; core works 100% with AI off)
import { useMutation } from '@tanstack/react-query';
import { useId, useMemo, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  EMAIL_SIGNUP_ACCENT_PRESETS,
  EMAIL_SIGNUP_BUTTON_LABEL_MAX,
  EMAIL_SIGNUP_EMBED_ORIGINS_MAX,
  EMAIL_SIGNUP_REDIRECT_URL_MAX,
  buildEmailEmbedIframeSnippet,
  normalizeEmailEmbedOrigin,
  normalizeEmailSignupRedirectUrl,
  type EmailSignupAccentPreset,
  type EmailSignupForm,
  type EmailTopic,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Sheet, SheetBody, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Switch } from '@ludy/ui/components/switch';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from './ai-action-button.tsx';
import { ErrorText, Field } from './ui.tsx';
import { serverOrigin } from '../lib/api-base.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$/;

const refreshForms = () => queryClient.invalidateQueries({ queryKey: orpc.email.signupForms.key() });

function escapeHtml(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function hostedSignupFormUrl(slug: string, origin: string = serverOrigin()): string {
  return `${origin}/-/f/${slug}`;
}

export function embedSignupFormUrl(slug: string, origin: string = serverOrigin()): string {
  return `${origin}/-/f/${slug}?embed=1`;
}

/** Builds a clean, HTML-escaped <iframe> embed snippet pointing at the origin-locked ?embed=1 endpoint. */
export function buildEmbedIframeSnippet(opts: {
  slug: string;
  title: string;
  origin?: string | undefined;
}): string {
  return buildEmailEmbedIframeSnippet({
    src: embedSignupFormUrl(opts.slug, opts.origin),
    title: opts.title,
  });
}

/** Parses newline- or comma-separated embed origins into deduplicated valid origins and invalid entries. */
export function parseOriginLines(raw: string): { valid: string[]; invalid: string[] } {
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  const tokens = raw
    .split(/[\n,]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  for (const token of tokens) {
    const normalized = normalizeEmailEmbedOrigin(token);
    if (!normalized) {
      invalid.push(token);
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      valid.push(normalized);
    }
  }
  return { valid, invalid };
}

function nextConsentVersion(current: string): string {
  const match = /^v(\d+)$/i.exec(current.trim());
  if (match) return `v${Number(match[1]) + 1}`;
  return `${current.trim().slice(0, 34)}-v2`;
}

/** Builds a script-free HTML document for sandbox="" live iframe preview using CSS system colors only. */
export function buildSandboxedSignupPreviewHtml(opts: {
  title: string;
  description: string | null;
  topicName: string;
  consentText: string;
  buttonLabel: string | null;
  doubleOptIn: boolean;
  accentPreset: EmailSignupAccentPreset;
  collectPhone: boolean;
  collectCompany: boolean;
  locale: 'vi' | 'en';
}): string {
  const isEn = opts.locale === 'en';
  const title = opts.title.trim() || (isEn ? 'Newsletter signup' : 'Đăng ký nhận bản tin');
  const submitText =
    opts.buttonLabel?.trim() ||
    (opts.doubleOptIn
      ? isEn
        ? 'Subscribe and confirm by email'
        : 'Đăng ký và nhận email xác nhận'
      : isEn
        ? 'Subscribe'
        : 'Đăng ký nhận email');
  const accentBorderStyle =
    opts.accentPreset === 'brand'
      ? 'border-top:3px solid AccentColor;'
      : opts.accentPreset === 'emerald'
        ? 'border-top:3px solid CanvasText;'
        : opts.accentPreset === 'amber'
          ? 'border-top:3px dashed CanvasText;'
          : 'border-top:2px solid GrayText;';
  const buttonStyle =
    opts.accentPreset === 'brand'
      ? 'background:AccentColor;color:AccentColorText;'
      : 'background:CanvasText;color:Canvas;';
  const phoneField = opts.collectPhone
    ? `<label style="display:block;font-size:12px;font-weight:600;margin:0 0 4px;">${isEn ? 'Phone (optional)' : 'Số điện thoại (không bắt buộc)'}</label><div style="height:36px;border:1px solid GrayText;border-radius:6px;margin:0 0 10px;padding:8px 10px;font-size:13px;color:GrayText;box-sizing:border-box;">0901 234 567</div>`
    : '';
  const companyField = opts.collectCompany
    ? `<label style="display:block;font-size:12px;font-weight:600;margin:0 0 4px;">${isEn ? 'Company / Store (optional)' : 'Công ty / Cửa hàng (không bắt buộc)'}</label><div style="height:36px;border:1px solid GrayText;border-radius:6px;margin:0 0 10px;padding:8px 10px;font-size:13px;color:GrayText;box-sizing:border-box;">${isEn ? 'ABC Co., Ltd' : 'Công ty TNHH ABC'}</div>`
    : '';
  const descHtml = opts.description?.trim()
    ? `<p style="margin:0 0 12px;font-size:13px;color:GrayText;line-height:1.45;">${escapeHtml(opts.description.trim())}</p>`
    : '';
  const consentBody =
    opts.consentText.trim() ||
    (isEn ? 'Consent text will appear here.' : 'Nội dung xin đồng ý sẽ hiển thị tại đây.');

  return `<!doctype html><html lang="${isEn ? 'en' : 'vi'}"><head><meta charset="utf-8" /></head><body style="margin:0;padding:12px;font-family:system-ui,-apple-system,sans-serif;background:Canvas;color:CanvasText;"><main style="max-width:440px;margin:0 auto;padding:16px;border:1px solid GrayText;${accentBorderStyle}border-radius:10px;box-sizing:border-box;"><h1 style="margin:0 0 4px;font-size:16px;line-height:1.35;">${escapeHtml(title)}</h1><p style="margin:0 0 10px;font-size:12px;color:GrayText;">${escapeHtml(opts.topicName)}</p>${descHtml}<label style="display:block;font-size:12px;font-weight:600;margin:0 0 4px;">${isEn ? 'Email address' : 'Địa chỉ email'}</label><div style="height:36px;border:1px solid GrayText;border-radius:6px;margin:0 0 10px;padding:8px 10px;font-size:13px;color:GrayText;box-sizing:border-box;">ten@example.com</div><label style="display:block;font-size:12px;font-weight:600;margin:0 0 4px;">${isEn ? 'Full name (optional)' : 'Họ và tên (không bắt buộc)'}</label><div style="height:36px;border:1px solid GrayText;border-radius:6px;margin:0 0 10px;padding:8px 10px;font-size:13px;color:GrayText;box-sizing:border-box;">${isEn ? 'Nguyen Van A' : 'Nguyễn Văn A'}</div>${phoneField}${companyField}<div style="font-size:12px;line-height:1.45;padding:8px 10px;border:1px solid GrayText;border-radius:6px;margin:0 0 12px;opacity:0.85;">${escapeHtml(consentBody)}</div><div style="width:100%;padding:10px 14px;border-radius:8px;font-size:13px;font-weight:600;text-align:center;box-sizing:border-box;${buttonStyle}">${escapeHtml(submitText)}</div></main></body></html>`;
}

export function EmailSignupFormsPanel({
  canManage,
  topics,
  forms,
}: {
  canManage: boolean;
  topics: readonly EmailTopic[];
  forms: readonly EmailSignupForm[];
}) {
  const t = useTranslations('email.topicsTab');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const activeTopics = useMemo(() => topics.filter((tp) => tp.archivedAt === null), [topics]);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [editingForm, setEditingForm] = useState<EmailSignupForm | null>(null);
  const [slug, setSlug] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [topicId, setTopicId] = useState(activeTopics[0]?.id ?? '');
  const [consentText, setConsentText] = useState('');
  const [consentTextVersion, setConsentTextVersion] = useState('v1');
  const [doubleOptIn, setDoubleOptIn] = useState(true);
  const [buttonLabel, setButtonLabel] = useState('');
  const [accentPreset, setAccentPreset] = useState<EmailSignupAccentPreset>('brand');
  const [collectPhone, setCollectPhone] = useState(false);
  const [collectCompany, setCollectCompany] = useState(false);
  const [redirectUrl, setRedirectUrl] = useState('');
  const [embedEnabled, setEmbedEnabled] = useState(false);
  const [originsText, setOriginsText] = useState('');
  const [aiGoal, setAiGoal] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const topicSelectId = useId();
  const accentLabelId = useId();

  const openCreateSheet = () => {
    setEditingForm(null);
    setSlug('');
    setTitle('');
    setDescription('');
    setTopicId(activeTopics[0]?.id ?? '');
    setConsentText('');
    setConsentTextVersion('v1');
    setDoubleOptIn(true);
    setButtonLabel('');
    setAccentPreset('brand');
    setCollectPhone(false);
    setCollectCompany(false);
    setRedirectUrl('');
    setEmbedEnabled(false);
    setOriginsText('');
    setAiGoal('');
    setLocalError(null);
    setSheetOpen(true);
  };

  const openEditSheet = (form: EmailSignupForm) => {
    setEditingForm(form);
    setSlug(form.slug);
    setTitle(form.title);
    setDescription(form.description ?? '');
    setTopicId(form.topicId);
    setConsentText(form.consentText);
    setConsentTextVersion(form.consentTextVersion);
    setDoubleOptIn(form.doubleOptIn);
    setButtonLabel(form.buttonLabel ?? '');
    setAccentPreset(form.accentPreset);
    setCollectPhone(form.collectPhone);
    setCollectCompany(form.collectCompany);
    setRedirectUrl(form.redirectUrl ?? '');
    setEmbedEnabled(form.embedEnabled);
    setOriginsText(form.embedAllowedOrigins.join('\n'));
    setAiGoal('');
    setLocalError(null);
    setSheetOpen(true);
  };

  const createForm = useMutation(
    orpc.email.createSignupForm.mutationOptions({
      onSuccess: async () => {
        setSheetOpen(false);
        toast(t('formAddedToast'));
        await refreshForms();
      },
    }),
  );

  const updateForm = useMutation(
    orpc.email.updateSignupForm.mutationOptions({
      onSuccess: async () => {
        setSheetOpen(false);
        toast(t('formSavedToast'));
        await refreshForms();
      },
    }),
  );

  const toggleFormEnabled = useMutation(
    orpc.email.updateSignupForm.mutationOptions({
      onSuccess: async () => {
        await refreshForms();
      },
    }),
  );

  const suggestCopy = useMutation(
    orpc.email.suggestSignupFormCopyWithAi.mutationOptions({
      onSuccess: (draft) => {
        setTitle(draft.title);
        setDescription(draft.description);
        setButtonLabel(draft.buttonLabel);
        toast(t('formAiAppliedToast'));
      },
    }),
  );

  const parsedOrigins = useMemo(() => parseOriginLines(originsText), [originsText]);
  const effectiveTopicId = topicId || activeTopics[0]?.id || '';
  const selectedTopicName =
    topics.find((tp) => tp.id === effectiveTopicId)?.name ?? editingForm?.topicName ?? activeTopics[0]?.name ?? '';

  const consentChanged = Boolean(editingForm && consentText.trim() !== editingForm.consentText.trim());
  const effectiveSlug = editingForm ? editingForm.slug : slug.trim();
  const canShowSnippet = Boolean(
    effectiveSlug && SLUG_RE.test(effectiveSlug) && embedEnabled && parsedOrigins.valid.length > 0 && parsedOrigins.invalid.length === 0,
  );
  const currentSnippet = useMemo(
    () => (canShowSnippet ? buildEmbedIframeSnippet({ slug: effectiveSlug, title }) : ''),
    [canShowSnippet, effectiveSlug, title],
  );

  const previewHtml = useMemo(
    () =>
      buildSandboxedSignupPreviewHtml({
        title,
        description: description.trim() || null,
        topicName: selectedTopicName,
        consentText,
        buttonLabel: buttonLabel.trim() || null,
        doubleOptIn,
        accentPreset,
        collectPhone,
        collectCompany,
        locale,
      }),
    [title, description, selectedTopicName, consentText, buttonLabel, doubleOptIn, accentPreset, collectPhone, collectCompany, locale],
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (!editingForm && !SLUG_RE.test(slug.trim())) {
      setLocalError(t('formSlugNeeded'));
      return;
    }
    if (!title.trim()) {
      setLocalError(t('formTitleNeeded'));
      return;
    }
    if (!consentText.trim()) {
      setLocalError(t('formConsentNeeded'));
      return;
    }
    if (parsedOrigins.invalid.length > 0) {
      setLocalError(t('formEmbedOriginsInvalid', { sample: parsedOrigins.invalid[0]! }));
      return;
    }
    if (parsedOrigins.valid.length > EMAIL_SIGNUP_EMBED_ORIGINS_MAX) {
      setLocalError(t('formEmbedOriginsLimit', { max: String(EMAIL_SIGNUP_EMBED_ORIGINS_MAX) }));
      return;
    }
    let normalizedRedirect: string | null = null;
    if (redirectUrl.trim()) {
      const checked = normalizeEmailSignupRedirectUrl(redirectUrl);
      if (!checked) {
        setLocalError(t('formRedirectInvalid'));
        return;
      }
      normalizedRedirect = checked;
    }

    if (editingForm) {
      const nextVersion = consentChanged
        ? (consentTextVersion.trim() === editingForm.consentTextVersion.trim()
            ? nextConsentVersion(editingForm.consentTextVersion)
            : consentTextVersion.trim())
        : undefined;
      updateForm.mutate({
        id: editingForm.id,
        title: title.trim(),
        description: description.trim() || null,
        topicId: effectiveTopicId,
        consentText: consentText.trim(),
        ...(nextVersion ? { consentTextVersion: nextVersion } : {}),
        doubleOptIn,
        embedEnabled,
        embedAllowedOrigins: parsedOrigins.valid,
        buttonLabel: buttonLabel.trim() || null,
        accentPreset,
        collectPhone,
        collectCompany,
        redirectUrl: normalizedRedirect,
        idempotencyKey: crypto.randomUUID(),
      });
      return;
    }

    createForm.mutate({
      slug: slug.trim(),
      title: title.trim(),
      description: description.trim() || null,
      topicId: effectiveTopicId,
      consentText: consentText.trim(),
      doubleOptIn,
      enabled: true,
      embedEnabled,
      embedAllowedOrigins: parsedOrigins.valid,
      buttonLabel: buttonLabel.trim() || null,
      accentPreset,
      collectPhone,
      collectCompany,
      redirectUrl: normalizedRedirect,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const saving = createForm.isPending || updateForm.isPending;
  const mutationError = createForm.error ?? updateForm.error;

  return (
    <div className="space-y-4" data-testid="email-signup-forms-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h2 className="text-base font-semibold text-foreground">{t('formsSectionTitle')}</h2>
          <InfoPopover label={t('formEmbedInfoAria')} title={t('formEmbedInfoTitle')}>
            {t('formEmbedInfoBody')}
          </InfoPopover>
        </div>
        {canManage && activeTopics.length > 0 && (
          <Button type="button" className={TOUCH_BUTTON} onClick={openCreateSheet} data-testid="email-signup-form-create-btn">
            {t('formAdd')}
          </Button>
        )}
      </div>

      {forms.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('formsEmpty')}</p>
      ) : (
        <div className="space-y-3">
          {forms.map((form) => {
            const path = `/-/f/${form.slug}`;
            const embedReady = form.embedEnabled && form.embedAllowedOrigins.length > 0;
            return (
              <Card key={form.id} padding="md" className="space-y-2.5" data-testid="email-signup-form-card">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-medium text-foreground">{form.title}</h3>
                    <Badge variant={form.enabled ? 'secondary' : 'outline'}>
                      {form.enabled ? t('formEnabledBadge') : t('formDisabledBadge')}
                    </Badge>
                    <Badge variant="outline">{form.doubleOptIn ? t('formDoiBadge') : t('formSingleBadge')}</Badge>
                    {embedReady && <Badge variant="secondary">{t('formEmbedActiveBadge')}</Badge>}
                    {form.embedEnabled && form.embedAllowedOrigins.length === 0 && (
                      <Badge variant="outline">{t('formEmbedNoOriginsBadge')}</Badge>
                    )}
                    <span className="text-xs text-muted-foreground">{form.topicName}</span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      className={TOUCH_BUTTON}
                      onClick={() => {
                        void navigator.clipboard?.writeText(hostedSignupFormUrl(form.slug));
                        toast(t('formCopiedToast'));
                      }}
                    >
                      {t('formCopyUrl')}
                    </Button>
                    {embedReady && (
                      <Button
                        type="button"
                        variant="outline"
                        className={TOUCH_BUTTON}
                        data-testid="email-signup-form-copy-iframe"
                        onClick={() => {
                          void navigator.clipboard?.writeText(buildEmbedIframeSnippet({ slug: form.slug, title: form.title }));
                          toast(t('formEmbedSnippetCopiedToast'));
                        }}
                      >
                        {t('formCopyIframe')}
                      </Button>
                    )}
                    {canManage && (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          className={TOUCH_BUTTON}
                          data-testid="email-signup-form-customize-btn"
                          onClick={() => openEditSheet(form)}
                        >
                          {t('formCustomizeEmbed')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          className={TOUCH_BUTTON}
                          disabled={toggleFormEnabled.isPending}
                          onClick={() =>
                            toggleFormEnabled.mutate({
                              id: form.id,
                              enabled: !form.enabled,
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                        >
                          {form.enabled ? t('formToggleDisable') : t('formToggleEnable')}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
                <p className="text-xs font-mono text-muted-foreground">{t('formPublicUrl', { path })}</p>
                {embedReady && (
                  <p className="text-xs text-muted-foreground">
                    {t('formAllowedOriginsSummary', { origins: form.embedAllowedOrigins.join(', ') })}
                  </p>
                )}
                <p className="text-sm text-muted-foreground">{form.consentText}</p>
              </Card>
            );
          })}
        </div>
      )}

      <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
        <SheetContent side="right" closeLabel={t('formCancel')} className="w-full sm:max-w-2xl">
          <form onSubmit={handleSubmit} className="flex h-full flex-col">
            <SheetHeader>
              <div className="flex items-center gap-1.5">
                <SheetTitle>{editingForm ? t('formEditTitle') : t('formAddTitle')}</SheetTitle>
                <InfoPopover label={t('formEmbedInfoAria')} title={t('formEmbedInfoTitle')}>
                  {t('formEmbedInfoBody')}
                </InfoPopover>
              </div>
            </SheetHeader>

            <SheetBody className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                {!editingForm && (
                  <Field label={t('formSlug')}>
                    {(control) => (
                      <Input
                        {...control}
                        maxLength={60}
                        required
                        placeholder="ban-tin-thang"
                        value={slug}
                        onChange={(e) => setSlug(e.target.value)}
                        data-testid="email-signup-form-slug-input"
                      />
                    )}
                  </Field>
                )}
                <div className="space-y-1.5">
                  <label htmlFor={topicSelectId} className="block text-sm font-medium text-foreground">
                    {t('formTopic')}
                  </label>
                  <NativeSelect
                    id={topicSelectId}
                    className="w-full min-h-[44px]"
                    value={effectiveTopicId}
                    onChange={(e) => setTopicId(e.target.value)}
                  >
                    {editingForm && !activeTopics.some((tp) => tp.id === editingForm.topicId) && (
                      <NativeSelectOption value={editingForm.topicId}>{editingForm.topicName}</NativeSelectOption>
                    )}
                    {activeTopics.map((tp) => (
                      <NativeSelectOption key={tp.id} value={tp.id}>
                        {tp.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>

              <div className="rounded-lg border border-border bg-muted/30 p-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium text-foreground">{t('formAiSectionTitle')}</span>
                  <AiActionButton
                    type="button"
                    variant="outline"
                    size="sm"
                    aiModule="email"
                    className={TOUCH_BUTTON}
                    disabled={suggestCopy.isPending || !effectiveTopicId}
                    data-testid="email-signup-form-ai-suggest-btn"
                    onClick={() => {
                      if (!effectiveTopicId) return;
                      suggestCopy.mutate({
                        topicId: effectiveTopicId,
                        ...(aiGoal.trim() ? { goal: aiGoal.trim() } : {}),
                        language: locale,
                      });
                    }}
                  >
                    {suggestCopy.isPending ? t('formAiWorking') : t('formAiSuggestButton')}
                  </AiActionButton>
                </div>
                <Input
                  maxLength={400}
                  value={aiGoal}
                  onChange={(e) => setAiGoal(e.target.value)}
                  placeholder={t('formAiGoalPlaceholder')}
                  aria-label={t('formAiGoalLabel')}
                />
                {suggestCopy.error && <ErrorText>{errorMessage(suggestCopy.error)}</ErrorText>}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t('formTitle')}>
                  {(control) => (
                    <Input
                      {...control}
                      maxLength={120}
                      required
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      data-testid="email-signup-form-title-input"
                    />
                  )}
                </Field>
                <Field label={t('formButtonLabel')}>
                  {(control) => (
                    <Input
                      {...control}
                      maxLength={EMAIL_SIGNUP_BUTTON_LABEL_MAX}
                      placeholder={t('formButtonLabelPlaceholder')}
                      value={buttonLabel}
                      onChange={(e) => setButtonLabel(e.target.value)}
                      data-testid="email-signup-form-button-label-input"
                    />
                  )}
                </Field>
              </div>

              <Field label={t('formDescription')}>
                {(control) => (
                  <Input
                    {...control}
                    maxLength={500}
                    placeholder={t('formDescriptionPlaceholder')}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                )}
              </Field>

              <Field label={t('formConsentText')}>
                {(control) => (
                  <Textarea
                    {...control}
                    maxLength={1000}
                    required
                    rows={2}
                    value={consentText}
                    onChange={(e) => {
                      const next = e.target.value;
                      setConsentText(next);
                      if (
                        editingForm &&
                        next.trim() !== editingForm.consentText.trim() &&
                        consentTextVersion.trim() === editingForm.consentTextVersion.trim()
                      ) {
                        setConsentTextVersion(nextConsentVersion(editingForm.consentTextVersion));
                      }
                    }}
                  />
                )}
              </Field>

              {consentChanged && (
                <Field label={t('formConsentVersion')}>
                  {(control) => (
                    <Input
                      {...control}
                      maxLength={40}
                      required
                      value={consentTextVersion}
                      onChange={(e) => setConsentTextVersion(e.target.value)}
                    />
                  )}
                </Field>
              )}

              <div className="space-y-2 rounded-lg border border-border p-3">
                <span id={accentLabelId} className="block text-sm font-medium text-foreground">
                  {t('formAccentPreset')}
                </span>
                <SegmentedControl
                  aria-labelledby={accentLabelId}
                  value={accentPreset}
                  onValueChange={(v) => setAccentPreset(v as EmailSignupAccentPreset)}
                  className="w-full"
                >
                  {EMAIL_SIGNUP_ACCENT_PRESETS.map((preset) => (
                    <SegmentedControlItem key={preset} value={preset} className="min-h-[44px] flex-1">
                      {t(`accentPresets.${preset}`)}
                    </SegmentedControlItem>
                  ))}
                </SegmentedControl>
              </div>

              <div className="flex flex-wrap items-center gap-4 rounded-lg border border-border px-3 py-2">
                <label className="inline-flex min-h-[44px] items-center gap-2 text-sm text-foreground cursor-pointer">
                  <Switch checked={doubleOptIn} onCheckedChange={(c) => setDoubleOptIn(Boolean(c))} />
                  <span>{t('formDoi')}</span>
                </label>
                <label className="inline-flex min-h-[44px] items-center gap-2 text-sm text-foreground cursor-pointer">
                  <Switch checked={collectPhone} onCheckedChange={(c) => setCollectPhone(Boolean(c))} />
                  <span>{t('formCollectPhone')}</span>
                </label>
                <label className="inline-flex min-h-[44px] items-center gap-2 text-sm text-foreground cursor-pointer">
                  <Switch checked={collectCompany} onCheckedChange={(c) => setCollectCompany(Boolean(c))} />
                  <span>{t('formCollectCompany')}</span>
                </label>
              </div>

              <Field label={t('formRedirectUrl')}>
                {(control) => (
                  <Input
                    {...control}
                    type="url"
                    maxLength={EMAIL_SIGNUP_REDIRECT_URL_MAX}
                    placeholder="https://website.vn/cam-on"
                    value={redirectUrl}
                    onChange={(e) => setRedirectUrl(e.target.value)}
                  />
                )}
              </Field>

              <div className="space-y-3 rounded-lg border border-border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex min-h-[44px] items-center gap-2 text-sm font-medium text-foreground cursor-pointer">
                    <Switch
                      checked={embedEnabled}
                      onCheckedChange={(c) => setEmbedEnabled(Boolean(c))}
                      data-testid="email-signup-form-embed-switch"
                    />
                    <span>{t('formEmbedToggle')}</span>
                  </label>
                  <InfoPopover label={t('formEmbedOriginsInfoAria')} title={t('formEmbedOriginsLabel')}>
                    {t('formEmbedOriginsInfoBody')}
                  </InfoPopover>
                </div>

                {embedEnabled && (
                  <>
                    <Field label={t('formEmbedOriginsLabel')}>
                      {(control) => (
                        <Textarea
                          {...control}
                          rows={3}
                          placeholder={'https://cuahang.vn\nhttps://www.cuahang.vn'}
                          value={originsText}
                          onChange={(e) => setOriginsText(e.target.value)}
                          data-testid="email-signup-form-origins-input"
                        />
                      )}
                    </Field>
                    {parsedOrigins.invalid.length > 0 && (
                      <ErrorText>{t('formEmbedOriginsInvalid', { sample: parsedOrigins.invalid[0]! })}</ErrorText>
                    )}
                    {canShowSnippet && (
                      <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-medium text-foreground">{t('formIframeSnippetTitle')}</span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className={TOUCH_BUTTON}
                            onClick={() => {
                              void navigator.clipboard?.writeText(currentSnippet);
                              toast(t('formEmbedSnippetCopiedToast'));
                            }}
                          >
                            {t('formCopyIframe')}
                          </Button>
                        </div>
                        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded border border-border bg-background p-2 text-xs font-mono text-foreground">
                          {currentSnippet}
                        </pre>
                      </div>
                    )}
                  </>
                )}
              </div>

              <div className="space-y-2">
                <span className="block text-sm font-medium text-foreground">{t('formPreviewTitle')}</span>
                <iframe
                  sandbox=""
                  aria-label={t('formPreviewTitle')}
                  srcDoc={previewHtml}
                  className="h-80 w-full rounded-lg border border-border bg-background"
                  data-testid="email-signup-form-preview-iframe"
                />
              </div>

              {localError && <ErrorText>{localError}</ErrorText>}
              {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}
            </SheetBody>

            <SheetFooter className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => setSheetOpen(false)}>
                {t('formCancel')}
              </Button>
              <Button type="submit" className={TOUCH_BUTTON} disabled={saving} data-testid="email-signup-form-save-btn">
                {editingForm ? t('formSave') : t('formAdd')}
              </Button>
            </SheetFooter>
          </form>
        </SheetContent>
      </Sheet>
    </div>
  );
}
