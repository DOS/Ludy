// SPDX-License-Identifier: AGPL-3.0-only
// Shared custom org branding header, footer, and primary CTA styling for public eSign pages (#6411).
import type { CSSProperties, ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { cn } from '@ludy/ui/lib/utils';
import { brandName } from '../../i18n/brand.ts';
import { LocaleSwitcher } from '../../i18n/provider.tsx';
import {
  sanitizeSignPublicBranding,
  signBrandAccentStyle,
  type SignPublicBranding,
} from '../../lib/sign-branding.ts';
import { Logo } from '../ui.tsx';

export interface SignBrandedHeaderProps {
  branding?: SignPublicBranding | null | undefined;
  orgName?: string | null | undefined;
  badgeContent?: ReactNode;
  rightContent?: ReactNode;
}

export function SignBrandedHeader({
  branding,
  orgName,
  badgeContent,
  rightContent,
}: SignBrandedHeaderProps) {
  const t = useTranslations('sign.branding');
  const safeBranding = sanitizeSignPublicBranding(branding);
  const accentStyle = signBrandAccentStyle(safeBranding?.accentColor);
  const brandLabel = safeBranding?.displayName || orgName?.trim() || '';

  if (!safeBranding) {
    return (
      <header className="border-b bg-card px-4 py-3">
        <div className="mx-auto flex max-w-3xl flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Logo />
            {badgeContent}
          </div>
          {rightContent}
        </div>
      </header>
    );
  }

  return (
    <header className="border-b bg-card" style={accentStyle} data-testid="sign-branded-header">
      {safeBranding.accentColor ? (
        <div
          aria-hidden="true"
          className="h-1.5 w-full bg-[var(--sign-brand-accent)]"
          data-testid="sign-brand-accent-bar"
        />
      ) : null}
      <div className="mx-auto flex max-w-3xl flex-col gap-1.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5" data-testid="sign-branded-header-mark">
          {safeBranding.logoDataUrl ? (
            <img
              src={safeBranding.logoDataUrl}
              alt={brandLabel || t('logoAltFallback')}
              className="h-9 w-auto max-w-40 shrink-0 rounded object-contain"
              data-testid="sign-brand-logo-img"
            />
          ) : null}
          {safeBranding.displayName || !safeBranding.logoDataUrl ? (
            brandLabel ? (
              <span
                className="min-w-0 font-semibold tracking-tight text-foreground [overflow-wrap:anywhere]"
                data-testid="sign-brand-display-name"
              >
                {brandLabel}
              </span>
            ) : (
              <span className="inline-flex items-center gap-2 font-semibold tracking-tight text-foreground">
                {brandName()}
              </span>
            )
          ) : null}
          {badgeContent}
        </div>
        {rightContent}
      </div>
    </header>
  );
}

// Right side of the public signing header (#8406): the page's security note plus the Vietnamese/English switch, so a
// foreign counterparty can read the signing UI in English. The switch only changes the UI language in this browser
// (localStorage, see i18n/runtime.ts); it calls no API, and the document itself is never translated. SegmentedControl
// gives 44px targets on a phone, arrow-key roving focus and a labelled radiogroup.
export function SignPublicHeaderActions({ note }: { note?: ReactNode }) {
  return (
    <div
      className="flex min-w-0 items-center justify-between gap-3 sm:justify-end"
      data-testid="sign-public-header-actions"
    >
      {note ? <span className="min-w-0 text-xs leading-relaxed text-muted-foreground">{note}</span> : null}
      <div className="shrink-0" data-testid="sign-public-locale-switcher">
        <LocaleSwitcher />
      </div>
    </div>
  );
}

export function SignBrandedFooter({
  branding,
}: {
  branding?: SignPublicBranding | null | undefined;
}) {
  const t = useTranslations('sign.branding');
  const safeBranding = sanitizeSignPublicBranding(branding);
  if (!safeBranding) return null;

  const showLudyBadge = !safeBranding.hideLudyBadge;
  if (!safeBranding.footerText && !showLudyBadge) return null;

  return (
    <footer className="border-t bg-card/60 px-4 py-4" data-testid="sign-branded-footer">
      <div className="mx-auto flex max-w-3xl flex-col gap-2 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
        {safeBranding.footerText ? (
          <p className="min-w-0 [overflow-wrap:anywhere]" data-testid="sign-brand-footer-text">
            {safeBranding.footerText}
          </p>
        ) : (
          <span />
        )}
        {showLudyBadge ? (
          <span className="shrink-0 text-subtle-foreground" data-testid="sign-brand-ludy-badge">
            {t('poweredByLudy')}
          </span>
        ) : null}
      </div>
    </footer>
  );
}

export function getBrandedCtaAttributes(branding?: SignPublicBranding | null | undefined): {
  style?: CSSProperties | undefined;
  className?: string | undefined;
  'data-sign-branded-cta'?: 'true' | undefined;
} {
  const safeBranding = sanitizeSignPublicBranding(branding);
  if (!safeBranding?.accentColor) return {};
  const style = signBrandAccentStyle(safeBranding.accentColor);
  if (!style) return {};
  return {
    style,
    className: cn('bg-[var(--sign-brand-accent)] text-brand-ink hover:opacity-90'),
    'data-sign-branded-cta': 'true',
  };
}
