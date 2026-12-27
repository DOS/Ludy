// SPDX-License-Identifier: AGPL-3.0-only
// Public seller contact strip for the folded 1-link signing ceremony (/-/sign#<token>, Wave 55C #13136).
// Strict allowlist: renders ONLY safe public contact fields (name, role, phone, Zalo, email) with zero internal org secrets.
import { useTranslations } from 'use-intl';
import { buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import {
  safeMailtoHref,
  safeTelHref,
  safeZaloHref,
  sanitizePublicSellerContact,
  type PublicSellerContact,
} from '../../lib/sign-api.ts';

export {
  safeMailtoHref,
  safeTelHref,
  safeZaloHref,
  sanitizePublicSellerContact,
  type PublicSellerContact,
};

export interface SellerContactStripProps {
  contact: PublicSellerContact | null | undefined;
  className?: string | undefined;
}

export function SellerContactStrip({ contact, className }: SellerContactStripProps) {
  const t = useTranslations('sign.ceremony.sellerContact');
  const sanitized = sanitizePublicSellerContact(contact);
  if (!sanitized) return null;

  const telHref = safeTelHref(sanitized.phone);
  const mailHref = safeMailtoHref(sanitized.email);
  const zaloHref = safeZaloHref(sanitized.zaloUrl);

  return (
    <section
      aria-label={t('heading')}
      className={cn('min-w-0', className)}
      data-testid="seller-contact-strip"
    >
      <Card className="border-border bg-card shadow-sm">
        <CardContent className="flex flex-col gap-3 px-3 py-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-4">
          <div className="min-w-0 space-y-0.5">
            <p className="text-xs font-medium text-muted-foreground">{t('heading')}</p>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
              {sanitized.name ? (
                <span
                  className="min-w-0 font-semibold text-foreground [overflow-wrap:anywhere]"
                  data-testid="seller-contact-name"
                >
                  {sanitized.name}
                </span>
              ) : null}
              {sanitized.role ? (
                <span
                  className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]"
                  data-testid="seller-contact-role"
                >
                  {sanitized.role}
                </span>
              ) : null}
            </div>
          </div>

          {telHref || zaloHref || mailHref ? (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {telHref && sanitized.phone ? (
                <a
                  href={telHref}
                  className={cn(
                    buttonVariants({ variant: 'outline', size: 'sm' }),
                    'min-h-11 max-w-full shrink-0 gap-1.5 px-3 text-xs [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  )}
                  data-testid="seller-contact-phone-link"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.75}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className="size-3.5 shrink-0"
                  >
                    <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
                  </svg>
                  <span className="min-w-0 truncate">{t('call', { phone: sanitized.phone })}</span>
                </a>
              ) : null}
              {zaloHref ? (
                <a
                  href={zaloHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn(
                    buttonVariants({ variant: 'outline', size: 'sm' }),
                    'min-h-11 shrink-0 gap-1.5 px-3 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  )}
                  data-testid="seller-contact-zalo-link"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.75}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className="size-3.5 shrink-0"
                  >
                    <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
                  </svg>
                  <span>{t('zalo')}</span>
                </a>
              ) : null}
              {mailHref ? (
                <a
                  href={mailHref}
                  className={cn(
                    buttonVariants({ variant: 'outline', size: 'sm' }),
                    'min-h-11 shrink-0 gap-1.5 px-3 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  )}
                  data-testid="seller-contact-email-link"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.75}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className="size-3.5 shrink-0"
                  >
                    <rect width="20" height="16" x="2" y="4" rx="2" />
                    <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
                  </svg>
                  <span>{t('email')}</span>
                </a>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>
    </section>
  );
}
