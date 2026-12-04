// SPDX-License-Identifier: AGPL-3.0-only
// eSign custom org branding settings card with side-by-side public page & invite email live preview (#6411).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_BRAND_DISPLAY_NAME_MAX,
  SIGN_BRAND_FOOTER_TEXT_MAX,
  SIGN_BRAND_GREETING_MAX,
  SIGN_BRAND_LOGO_MAX_BYTES,
  SIGN_BRAND_LOGO_MAX_SIDE,
  type SignBrandingSaveInput,
  type SignBrandingSettings,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import {
  SIGN_BRAND_ACCENT_PRESETS,
  SIGN_BRAND_DEFAULT_ACCENT,
  SIGN_BRAND_LOGO_ACCEPT_TYPES,
  SIGN_BRAND_MIN_CONTRAST_ON_WHITE,
  isAccessibleSignBrandAccent,
  isValidSignBrandLogoDataUrl,
  makeSignBrandLogoDataUrl,
  normalizeSignBrandHex,
  signBrandAccentStyle,
  signBrandContrastRatioOnWhite,
} from '../../lib/sign-branding.ts';
import { toast } from '../../lib/toast.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { ErrorText, ListSkeleton, Logo } from '../ui.tsx';

export function canManageSignBranding(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function evaluateSignBrandAccent(raw: string): {
  normalizedHex: string | null;
  contrastRatio: number | null;
  status: 'empty' | 'ok' | 'invalid' | 'low_contrast';
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { normalizedHex: null, contrastRatio: null, status: 'empty' };
  }
  const normalizedHex = normalizeSignBrandHex(trimmed);
  if (!normalizedHex) {
    return { normalizedHex: null, contrastRatio: null, status: 'invalid' };
  }
  const contrastRatio = signBrandContrastRatioOnWhite(normalizedHex);
  return {
    normalizedHex,
    contrastRatio,
    status: isAccessibleSignBrandAccent(normalizedHex) ? 'ok' : 'low_contrast',
  };
}

export interface SignBrandingViewProps {
  role: string | null | undefined;
  orgName?: string | null | undefined;
  slug?: string | null | undefined;
  saved: SignBrandingSettings | null;
  configured: boolean;
  loading?: boolean | undefined;
  loadError?: unknown;
  saving?: boolean | undefined;
  resetting?: boolean | undefined;
  saveError?: unknown;
  resetError?: unknown;
  onSave?: ((input: SignBrandingSaveInput) => Promise<void> | void) | undefined;
  onReset?: (() => Promise<void> | void) | undefined;
}

export function SignBrandingView({
  role,
  orgName,
  slug,
  saved,
  configured,
  loading = false,
  loadError,
  saving = false,
  resetting = false,
  saveError,
  resetError,
  onSave,
  onReset,
}: SignBrandingViewProps) {
  const t = useTranslations('sign.branding');
  const idPrefix = useId();
  const canEdit = canManageSignBranding(role);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const prevSlugRef = useRef(slug);

  const [displayNameDraft, setDisplayNameDraft] = useState<string | undefined>(undefined);
  const [logoDraft, setLogoDraft] = useState<string | null | undefined>(undefined);
  const [accentDraft, setAccentDraft] = useState<string | undefined>(undefined);
  const [footerDraft, setFooterDraft] = useState<string | undefined>(undefined);
  const [greetingDraft, setGreetingDraft] = useState<string | undefined>(undefined);
  const [hideLudyBadgeDraft, setHideLudyBadgeDraft] = useState<boolean | undefined>(undefined);

  const [logoReading, setLogoReading] = useState(false);
  const [logoError, setLogoError] = useState<string | null>(null);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);

  const clearDrafts = () => {
    setDisplayNameDraft(undefined);
    setLogoDraft(undefined);
    setAccentDraft(undefined);
    setFooterDraft(undefined);
    setGreetingDraft(undefined);
    setHideLudyBadgeDraft(undefined);
    setLogoError(null);
  };

  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      clearDrafts();
      setConfirmResetOpen(false);
    }
  }, [slug]);

  const shown = {
    displayName: displayNameDraft ?? saved?.displayName ?? '',
    logoDataUrl: logoDraft === undefined ? (saved?.logoDataUrl ?? null) : logoDraft,
    accentInput: accentDraft ?? saved?.accentColor ?? '',
    footerText: footerDraft ?? saved?.footerText ?? '',
    defaultEmailGreeting: greetingDraft ?? saved?.defaultEmailGreeting ?? '',
    hideLudyBadge: hideLudyBadgeDraft ?? saved?.hideLudyBadge ?? false,
  };

  const dirty =
    displayNameDraft !== undefined ||
    logoDraft !== undefined ||
    accentDraft !== undefined ||
    footerDraft !== undefined ||
    greetingDraft !== undefined ||
    hideLudyBadgeDraft !== undefined;

  const accentCheck = evaluateSignBrandAccent(shown.accentInput);
  const normalizedHex = accentCheck.normalizedHex;
  const contrastRatio = accentCheck.contrastRatio;
  const accentError =
    accentCheck.status === 'invalid'
      ? t('accentInvalidError')
      : accentCheck.status === 'low_contrast'
        ? t('accentLowContrastError', {
            ratio: (contrastRatio ?? 0).toFixed(1),
            min: String(SIGN_BRAND_MIN_CONTRAST_ON_WHITE),
          })
        : null;

  const validPreviewAccent = normalizedHex && !accentError ? normalizedHex : null;
  const previewAccentStyle = signBrandAccentStyle(validPreviewAccent);
  const safePreviewLogo = isValidSignBrandLogoDataUrl(shown.logoDataUrl) ? shown.logoDataUrl : null;
  const previewBrandName = shown.displayName.trim() || orgName?.trim() || t('previewOrgFallback');
  const previewGreeting = shown.defaultEmailGreeting.trim() || t('previewEmailDefaultGreeting');
  const previewFooter = shown.footerText.trim() || null;

  const handleLogoFileChange = async (file: File | undefined) => {
    if (!file || !canEdit) return;
    setLogoError(null);
    setLogoReading(true);
    try {
      const dataUrl = await makeSignBrandLogoDataUrl(file);
      setLogoDraft(dataUrl);
    } catch (err) {
      setLogoError(errorMessage(err));
    } finally {
      setLogoReading(false);
    }
  };

  const handleSave = async () => {
    if (!canEdit || !onSave || accentError !== null || saving || resetting) return;
    try {
      await onSave({
        displayName: shown.displayName.trim() || null,
        logoDataUrl: safePreviewLogo,
        accentColor: validPreviewAccent,
        footerText: shown.footerText.trim() || null,
        defaultEmailGreeting: shown.defaultEmailGreeting.trim() || null,
        hideLudyBadge: shown.hideLudyBadge,
      });
      clearDrafts();
    } catch {
      // Mutation state and error toast already handle failed save feedback.
    }
  };

  const handleConfirmReset = async () => {
    if (!canEdit || !onReset || resetting || saving) return;
    setConfirmResetOpen(false);
    try {
      await onReset();
      clearDrafts();
    } catch {
      // Mutation state and error toast already handle failed reset feedback.
    }
  };

  const busy = saving || resetting || logoReading;
  const activeError = saveError ?? resetError ?? loadError;

  return (
    <Card data-testid="sign-branding-card">
      <CardHeader className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">{t('title')}</CardTitle>
          <Badge variant={configured ? 'success' : 'outline'} data-testid="sign-branding-status-badge">
            {configured ? t('statusConfigured') : t('statusDefault')}
          </Badge>
        </div>
        <CardDescription>{t('subtitle')}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-5">
        {loading ? (
          <ListSkeleton rows={3} />
        ) : (
          <>
            {!canEdit ? (
              <Alert data-testid="sign-brand-readonly-banner">
                <AlertDescription>{t('readOnlyNotice')}</AlertDescription>
              </Alert>
            ) : null}

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" data-testid="sign-branding-live-preview">
              {/* Public Signing Page Preview */}
              <div
                className="min-w-0 overflow-hidden rounded-lg border border-border bg-background"
                style={previewAccentStyle}
                data-testid="sign-branding-preview-ceremony"
              >
                <div className="border-b border-border bg-muted/30 px-3 py-1.5 text-xs font-medium text-muted-foreground">
                  {t('previewCeremonyLabel')}
                </div>
                <div
                  aria-hidden="true"
                  className={cn(
                    'h-1.5 w-full',
                    validPreviewAccent ? 'bg-[var(--sign-brand-accent)]' : 'bg-primary',
                  )}
                />
                <div className="space-y-3 p-3">
                  <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border pb-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                      {safePreviewLogo ? (
                        <img
                          src={safePreviewLogo}
                          alt={previewBrandName}
                          className="h-7 w-auto max-w-28 shrink-0 rounded object-contain"
                          data-testid="sign-branding-preview-logo"
                        />
                      ) : !shown.displayName.trim() && !configured && !dirty ? (
                        <Logo />
                      ) : null}
                      {(shown.displayName.trim() || configured || dirty || !safePreviewLogo) &&
                      (shown.displayName.trim() || configured || dirty) ? (
                        <span className="min-w-0 truncate text-sm font-semibold text-foreground">
                          {previewBrandName}
                        </span>
                      ) : null}
                    </div>
                    <span className="shrink-0 text-[11px] text-muted-foreground">{t('previewSecureBadge')}</span>
                  </div>
                  <div className="space-y-2 rounded-md border border-border bg-card p-2.5">
                    <p className="truncate text-xs font-medium text-foreground">{t('previewDocTitle')}</p>
                    <span
                      className={cn(
                        'inline-flex min-h-9 items-center rounded-md px-3 text-xs font-medium',
                        validPreviewAccent
                          ? 'bg-[var(--sign-brand-accent)] text-brand-ink'
                          : 'bg-primary text-primary-foreground',
                      )}
                      data-testid="sign-branding-preview-cta"
                    >
                      {t('previewSignCta')}
                    </span>
                  </div>
                  {(previewFooter || !shown.hideLudyBadge) ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-[11px] text-muted-foreground">
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {previewFooter ?? ''}
                      </span>
                      {!shown.hideLudyBadge ? (
                        <span className="shrink-0 text-subtle-foreground" data-testid="sign-branding-preview-ceremony-badge">
                          {t('poweredByLudy')}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>

              {/* Invite Email Card Preview */}
              <div
                className="min-w-0 overflow-hidden rounded-lg border border-border bg-background"
                style={previewAccentStyle}
                data-testid="sign-branding-preview-email"
              >
                <div className="border-b border-border bg-muted/30 px-3 py-1.5 text-xs font-medium text-muted-foreground">
                  {t('previewEmailLabel')}
                </div>
                <div
                  aria-hidden="true"
                  className={cn(
                    'h-1.5 w-full',
                    validPreviewAccent ? 'bg-[var(--sign-brand-accent)]' : 'bg-primary',
                  )}
                />
                <div className="space-y-3 p-3">
                  <div className="space-y-0.5 border-b border-border pb-2 text-xs">
                    <p className="min-w-0 truncate text-muted-foreground">
                      <span className="font-medium text-foreground">{t('previewEmailFrom')}: </span>
                      <span>{previewBrandName}</span>
                    </p>
                    <p className="min-w-0 truncate font-medium text-foreground">{t('previewEmailSubject')}</p>
                  </div>
                  <div className="space-y-2.5 rounded-md border border-border bg-card p-2.5 text-xs">
                    <p className="min-w-0 whitespace-pre-line text-foreground [overflow-wrap:anywhere]">
                      {previewGreeting}
                    </p>
                    <span
                      className={cn(
                        'inline-flex min-h-9 items-center rounded-md px-3 text-xs font-medium',
                        validPreviewAccent
                          ? 'bg-[var(--sign-brand-accent)] text-brand-ink'
                          : 'bg-primary text-primary-foreground',
                      )}
                    >
                      {t('previewEmailCta')}
                    </span>
                  </div>
                  {(previewFooter || !shown.hideLudyBadge) ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-[11px] text-muted-foreground">
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {previewFooter ?? ''}
                      </span>
                      {!shown.hideLudyBadge ? (
                        <span className="shrink-0 text-subtle-foreground" data-testid="sign-branding-preview-email-badge">
                          {t('poweredByLudy')}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={`${idPrefix}-display-name`}>{t('displayNameLabel')}</Label>
                <Input
                  id={`${idPrefix}-display-name`}
                  className="min-h-11"
                  maxLength={SIGN_BRAND_DISPLAY_NAME_MAX}
                  disabled={!canEdit || busy}
                  placeholder={t('displayNamePlaceholder')}
                  value={shown.displayName}
                  onChange={(e) => setDisplayNameDraft(e.target.value)}
                  data-testid="sign-brand-display-name-input"
                />
                <p className="text-xs text-muted-foreground">{t('displayNameHint')}</p>
              </div>

              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={`${idPrefix}-logo-file`}>{t('logoLabel')}</Label>
                <input
                  ref={fileInputRef}
                  id={`${idPrefix}-logo-file`}
                  type="file"
                  accept={SIGN_BRAND_LOGO_ACCEPT_TYPES.join(',')}
                  disabled={!canEdit || busy}
                  className="sr-only"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    void handleLogoFileChange(file);
                  }}
                  data-testid="sign-brand-logo-file-input"
                />
                <div className="flex flex-wrap items-center gap-2">
                  {safePreviewLogo ? (
                    <div className="flex h-11 items-center rounded-md border border-border bg-card px-2">
                      <img
                        src={safePreviewLogo}
                        alt={previewBrandName}
                        className="h-8 w-auto max-w-28 object-contain"
                        data-testid="sign-brand-logo-thumbnail"
                      />
                    </div>
                  ) : null}
                  {canEdit ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      disabled={busy}
                      loading={logoReading}
                      onClick={() => fileInputRef.current?.click()}
                      data-testid="sign-brand-logo-upload-btn"
                    >
                      {t('logoUploadButton')}
                    </Button>
                  ) : null}
                  {canEdit && safePreviewLogo ? (
                    <Button
                      type="button"
                      variant="ghost"
                      className="min-h-11"
                      disabled={busy}
                      onClick={() => {
                        setLogoDraft(null);
                        setLogoError(null);
                      }}
                      data-testid="sign-brand-logo-remove-btn"
                    >
                      {t('logoRemoveButton')}
                    </Button>
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground">
                  {t('logoHint', {
                    px: String(SIGN_BRAND_LOGO_MAX_SIDE),
                    kb: String(SIGN_BRAND_LOGO_MAX_BYTES / 1024),
                  })}
                </p>
                {logoError ? (
                  <div data-testid="sign-brand-logo-error">
                    <ErrorText>{logoError}</ErrorText>
                  </div>
                ) : null}
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor={`${idPrefix}-accent-hex`}>{t('accentLabel')}</Label>
                {contrastRatio !== null && normalizedHex ? (
                  <Badge
                    variant={contrastRatio >= SIGN_BRAND_MIN_CONTRAST_ON_WHITE ? 'success' : 'destructive'}
                    data-testid="sign-brand-contrast-badge"
                  >
                    {t('contrastRatioBadge', {
                      ratio: contrastRatio.toFixed(1),
                      min: String(SIGN_BRAND_MIN_CONTRAST_ON_WHITE),
                    })}
                  </Badge>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('presetsGroupLabel')}>
                {SIGN_BRAND_ACCENT_PRESETS.map((preset) => {
                  const selected = normalizedHex === preset.hex;
                  return (
                    <button
                      key={preset.key}
                      type="button"
                      disabled={!canEdit || busy}
                      aria-label={t(`presets.${preset.key}`)}
                      aria-pressed={selected}
                      onClick={() => setAccentDraft(preset.hex)}
                      className={cn(
                        'inline-flex min-h-11 min-w-11 items-center justify-center rounded-md border p-1.5 transition',
                        selected ? 'border-foreground ring-2 ring-ring' : 'border-border hover:border-foreground/50',
                        (!canEdit || busy) && 'cursor-not-allowed opacity-60',
                      )}
                      data-testid={`sign-brand-preset-${preset.key}`}
                    >
                      <span
                        aria-hidden="true"
                        className="block h-6 w-6 rounded-sm bg-[var(--sign-brand-accent)]"
                        style={signBrandAccentStyle(preset.hex)}
                      />
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Label htmlFor={`${idPrefix}-accent-picker`} className="sr-only">
                  {t('accentColorPickerLabel')}
                </Label>
                <input
                  id={`${idPrefix}-accent-picker`}
                  type="color"
                  disabled={!canEdit || busy}
                  value={normalizedHex ?? SIGN_BRAND_DEFAULT_ACCENT}
                  onChange={(e) => setAccentDraft(e.target.value.toLowerCase())}
                  className="h-11 w-12 cursor-pointer rounded-md border border-field-border bg-transparent p-1 disabled:cursor-not-allowed disabled:opacity-60"
                  data-testid="sign-brand-accent-color-picker"
                />
                <Input
                  id={`${idPrefix}-accent-hex`}
                  className="min-h-11 max-w-44 font-mono"
                  maxLength={7}
                  disabled={!canEdit || busy}
                  placeholder={t('accentPlaceholder')}
                  value={shown.accentInput}
                  onChange={(e) => setAccentDraft(e.target.value)}
                  aria-invalid={accentError ? true : undefined}
                  data-testid="sign-brand-accent-input"
                />
                {canEdit && shown.accentInput ? (
                  <Button
                    type="button"
                    variant="ghost"
                    className="min-h-11"
                    disabled={busy}
                    onClick={() => setAccentDraft('')}
                    data-testid="sign-brand-accent-clear-btn"
                  >
                    {t('accentClearButton')}
                  </Button>
                ) : null}
              </div>

              {accentError ? (
                <p className="text-xs text-destructive" role="alert" data-testid="sign-brand-accent-error">
                  {accentError}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t('accentHint', { min: String(SIGN_BRAND_MIN_CONTRAST_ON_WHITE) })}
                </p>
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={`${idPrefix}-greeting`}>{t('greetingLabel')}</Label>
                <Textarea
                  id={`${idPrefix}-greeting`}
                  rows={3}
                  maxLength={SIGN_BRAND_GREETING_MAX}
                  disabled={!canEdit || busy}
                  placeholder={t('greetingPlaceholder')}
                  value={shown.defaultEmailGreeting}
                  onChange={(e) => setGreetingDraft(e.target.value)}
                  data-testid="sign-brand-greeting-input"
                />
                <p className="text-xs text-muted-foreground">{t('greetingHint')}</p>
              </div>

              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={`${idPrefix}-footer`}>{t('footerLabel')}</Label>
                <Textarea
                  id={`${idPrefix}-footer`}
                  rows={3}
                  maxLength={SIGN_BRAND_FOOTER_TEXT_MAX}
                  disabled={!canEdit || busy}
                  placeholder={t('footerPlaceholder')}
                  value={shown.footerText}
                  onChange={(e) => setFooterDraft(e.target.value)}
                  data-testid="sign-brand-footer-input"
                />
                <p className="text-xs text-muted-foreground">{t('footerHint')}</p>
              </div>
            </div>

            <label
              htmlFor={`${idPrefix}-hide-ludy-badge`}
              className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-field-border p-3 text-sm"
            >
              <Checkbox
                id={`${idPrefix}-hide-ludy-badge`}
                checked={shown.hideLudyBadge}
                disabled={!canEdit || busy}
                onCheckedChange={(checked) => setHideLudyBadgeDraft(checked === true)}
                className="mt-0.5"
                data-testid="sign-brand-hide-ludy-checkbox"
              />
              <span className="min-w-0 space-y-0.5">
                <span className="block font-medium text-foreground">{t('hideLudyBadgeLabel')}</span>
                <span className="block text-xs text-muted-foreground">{t('hideLudyBadgeHint')}</span>
              </span>
            </label>

            {activeError ? <ErrorText>{errorMessage(activeError)}</ErrorText> : null}

            {canEdit ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    className="min-h-11"
                    loading={saving}
                    disabled={busy || accentError !== null || (!dirty && configured)}
                    onClick={() => void handleSave()}
                    data-testid="sign-brand-save-btn"
                  >
                    {t('saveButton')}
                  </Button>
                  {dirty ? (
                    <Button
                      type="button"
                      variant="ghost"
                      className="min-h-11"
                      disabled={busy}
                      onClick={clearDrafts}
                      data-testid="sign-brand-cancel-btn"
                    >
                      {t('cancelButton')}
                    </Button>
                  ) : null}
                </div>
                {configured ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    loading={resetting}
                    disabled={busy}
                    onClick={() => setConfirmResetOpen(true)}
                    data-testid="sign-brand-reset-btn"
                  >
                    {t('resetButton')}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </CardContent>

      <ConfirmDialog
        open={confirmResetOpen}
        onOpenChange={setConfirmResetOpen}
        title={t('resetConfirmTitle')}
        description={t('resetConfirmDescription')}
        confirm={t('resetConfirmAction')}
        destructive
        disabled={resetting}
        onConfirm={() => void handleConfirmReset()}
      />
    </Card>
  );
}

export function SignBrandingCard({
  slug,
  role,
  orgName,
}: {
  slug: string | null;
  role: string | null | undefined;
  orgName?: string | null | undefined;
}) {
  const t = useTranslations('sign.branding');
  const brandingOrpc = (orpc as { sign?: { branding?: typeof orpc.sign.branding } } | undefined)?.sign?.branding;

  const brandingQuery = useQuery(
    brandingOrpc
      ? {
          ...brandingOrpc.get.queryOptions({ input: {} }),
          enabled: Boolean(slug),
        }
      : {
          queryKey: ['sign', 'branding', 'get', 'noop'],
          queryFn: async () => ({ configured: false, branding: null }),
          enabled: false,
        },
  );

  const invalidateBranding = async () => {
    if (!brandingOrpc) return;
    await queryClient.invalidateQueries({ queryKey: brandingOrpc.get.key() });
  };

  const saveMutation = useMutation(
    brandingOrpc
      ? {
          ...brandingOrpc.save.mutationOptions(),
          onSuccess: async () => {
            toast(t('savedToast'));
            await invalidateBranding();
          },
          onError: (err) => toast(errorMessage(err), 'error'),
        }
      : {
          mutationFn: async (_input: SignBrandingSaveInput) => {
            throw new Error('sign.branding.save unavailable');
          },
        },
  );

  const resetMutation = useMutation(
    brandingOrpc
      ? {
          ...brandingOrpc.reset.mutationOptions(),
          onSuccess: async () => {
            toast(t('resetToast'));
            await invalidateBranding();
          },
          onError: (err) => toast(errorMessage(err), 'error'),
        }
      : {
          mutationFn: async (_input: Record<string, never>) => {
            throw new Error('sign.branding.reset unavailable');
          },
        },
  );

  return (
    <SignBrandingView
      role={role}
      orgName={orgName}
      slug={slug}
      saved={brandingQuery.data?.branding ?? null}
      configured={Boolean(brandingQuery.data?.configured)}
      loading={brandingOrpc ? brandingQuery.isPending : false}
      loadError={brandingQuery.error}
      saving={saveMutation.isPending}
      resetting={resetMutation.isPending}
      saveError={saveMutation.error}
      resetError={resetMutation.error}
      onSave={async (input) => {
        await saveMutation.mutateAsync(input);
      }}
      onReset={async () => {
        await resetMutation.mutateAsync({});
      }}
    />
  );
}
