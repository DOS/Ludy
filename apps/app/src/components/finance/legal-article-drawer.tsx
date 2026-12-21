// SPDX-License-Identifier: AGPL-3.0-only
// Reusable offline bitemporal Vietnamese tax-law citation chip & slide-over drawer
// (Wave 7A-1B, issue #10816; backed by @ludy/l10n-vn Wave 7A-1A #10814 registry).
// Resolves every citation synchronously via resolveLegalCitation(legalRefId, asOfDate)
// with zero network requests, full keyboard/focus restoration (finalFocus), aria-expanded /
// aria-controls wiring, and >= 44px touch targets that wrap cleanly on 360px phones.
import { useEffect, useId, useMemo, useRef, useState, type ComponentProps } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { vietnamToday } from '@ludy/kernel-contract';
import {
  resolveLegalCitation,
  type LegalCitationId,
  type LegalCitationStatus,
  type ResolvedLegalCitation,
} from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { cn } from '@ludy/ui/lib/utils';

export const VAT_THRESHOLD_TRANSITION_DATE = '2025-07-01';

const VAT_THRESHOLD_TRANSITION_IDS: ReadonlySet<LegalCitationId> = new Set<LegalCitationId>([
  'vn/tt/219-2013-btc/art-15',
  'vn/luat/gtgt-48-2024-qh15/art-14',
  'vn/nd/181-2025-nd-cp/art-26',
]);

const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

const WRAP_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left leading-snug';

export function isVatThresholdTransitionCitation(id: LegalCitationId): boolean {
  return VAT_THRESHOLD_TRANSITION_IDS.has(id);
}

export function normalizeAsOfDate(asOfDate: string | null | undefined): string {
  const trimmed = asOfDate?.trim() ?? '';
  if (ISO_DATE_RE.test(trimmed)) {
    const [y, m, d] = trimmed.split('-').map(Number) as [number, number, number];
    const probe = new Date(Date.UTC(y, m - 1, d));
    if (
      probe.getUTCFullYear() === y &&
      probe.getUTCMonth() === m - 1 &&
      probe.getUTCDate() === d
    ) {
      return trimmed;
    }
  }
  return vietnamToday();
}

export function safeResolveLegalCitation(
  legalRefId: string | null | undefined,
  asOfDate: string | null | undefined,
): ResolvedLegalCitation | null {
  const id = legalRefId?.trim() ?? '';
  if (id.length === 0) return null;
  const effectiveDate = normalizeAsOfDate(asOfDate);
  try {
    return resolveLegalCitation(id, effectiveDate);
  } catch {
    try {
      return resolveLegalCitation(id, vietnamToday());
    } catch {
      return null;
    }
  }
}

export function formatLegalDate(isoDate: string, locale: 'vi' | 'en'): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) return isoDate;
  if (locale === 'vi') return `${match[3]}/${match[2]}/${match[1]}`;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

export function legalStatusBadgeVariant(
  status: LegalCitationStatus,
): 'success' | 'warning' | 'destructive' | 'secondary' {
  switch (status) {
    case 'effective':
      return 'success';
    case 'amended':
      return 'warning';
    case 'superseded':
      return 'destructive';
    case 'not_yet_effective':
      return 'secondary';
  }
}

export interface LegalArticleDrawerProps {
  open: boolean;
  onClose: () => void;
  legalRefId: string | null | undefined;
  asOfDate: string;
  drawerId?: string | undefined;
  finalFocus?: ComponentProps<typeof SheetContent>['finalFocus'] | undefined;
  onSelectCitation?: ((nextId: LegalCitationId) => void) | undefined;
  'data-testid'?: string | undefined;
}

export function LegalArticleDrawer({
  open,
  onClose,
  legalRefId,
  asOfDate,
  drawerId,
  finalFocus,
  onSelectCitation,
  'data-testid': testId = 'legal-article-drawer',
}: LegalArticleDrawerProps) {
  const t = useTranslations('legalCitation');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const [localRefId, setLocalRefId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) setLocalRefId(null);
  }, [open]);

  useEffect(() => {
    setLocalRefId(null);
  }, [legalRefId, asOfDate]);

  const effectiveRefId = onSelectCitation ? (legalRefId ?? null) : (localRefId ?? legalRefId ?? null);
  const normalizedDate = useMemo(() => normalizeAsOfDate(asOfDate), [asOfDate]);
  const resolved = useMemo(
    () => safeResolveLegalCitation(effectiveRefId, normalizedDate),
    [effectiveRefId, normalizedDate],
  );

  const citation = resolved?.citation ?? null;
  const status = resolved?.status ?? null;
  const activeCitation = resolved?.activeCitation ?? null;
  const hasDifferentActive =
    citation !== null && activeCitation !== null && activeCitation.id !== citation.id;
  const showVatTransition = citation !== null && isVatThresholdTransitionCitation(citation.id);

  const summaryText = citation ? (locale === 'en' ? citation.summaryEn : citation.summaryVi) : '';
  const titleText = citation ? (locale === 'en' ? citation.titleEn : citation.titleVi) : '';
  const amendedNote = citation
    ? (locale === 'en' ? citation.amendedNoteEn : citation.amendedNoteVi)
    : null;

  const handleJumpToCitation = (nextId: LegalCitationId) => {
    if (onSelectCitation) {
      onSelectCitation(nextId);
    } else {
      setLocalRefId(nextId);
    }
  };

  return (
    <Sheet open={open && citation !== null} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        id={drawerId}
        closeLabel={t('closeDrawer')}
        {...(finalFocus === undefined ? {} : { finalFocus })}
        data-testid={testId}
        className="sm:max-w-lg"
      >
        {citation && status ? (
          <>
            <SheetHeader>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge
                  variant={legalStatusBadgeVariant(status)}
                  className={WRAP_BADGE_CLASS}
                  data-testid="legal-drawer-status-badge"
                >
                  {t(`status.${status}`)}
                </Badge>
                <Badge
                  variant="outline"
                  className={WRAP_BADGE_CLASS}
                  data-testid="legal-drawer-as-of-badge"
                >
                  {t('evaluatedAsOf', { date: formatLegalDate(normalizedDate, locale) })}
                </Badge>
              </div>
              <SheetTitle data-testid="legal-drawer-title">{citation.shortCode}</SheetTitle>
              <SheetDescription data-testid="legal-drawer-subtitle">{titleText}</SheetDescription>
            </SheetHeader>

            <SheetBody className="space-y-4">
              <section className="space-y-1.5" aria-labelledby={drawerId ? `${drawerId}-summary` : undefined}>
                <h3
                  id={drawerId ? `${drawerId}-summary` : undefined}
                  className="text-xs font-semibold text-muted-foreground"
                >
                  {t('summaryHeading')}
                </h3>
                <p
                  className="text-sm leading-relaxed text-foreground"
                  data-testid="legal-drawer-summary"
                >
                  {summaryText}
                </p>
              </section>

              <section
                className="rounded-lg border border-border bg-muted/30 p-3 space-y-2"
                data-testid="legal-drawer-effective-range"
              >
                <h3 className="text-xs font-semibold text-muted-foreground">
                  {t('effectiveRangeHeading')}
                </h3>
                <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                  <div>
                    <dt className="text-muted-foreground">{t('effectiveFromLabel')}</dt>
                    <dd className="mt-0.5 font-medium text-foreground">
                      {formatLegalDate(citation.effectiveFrom, locale)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">{t('effectiveToLabel')}</dt>
                    <dd className="mt-0.5 font-medium text-foreground">
                      {citation.effectiveTo
                        ? formatLegalDate(citation.effectiveTo, locale)
                        : t('effectiveOngoing')}
                    </dd>
                  </div>
                </dl>
              </section>

              {showVatTransition ? (
                <section
                  className="rounded-lg border border-warning/40 bg-warning/10 p-3 space-y-1.5"
                  data-testid="legal-drawer-vat-transition"
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-warning">
                    <NavIcon name="info" className="size-4" />
                    <h3>{t('vatTransitionHeading')}</h3>
                  </div>
                  <p className="text-xs leading-relaxed text-foreground">
                    {normalizedDate >= VAT_THRESHOLD_TRANSITION_DATE
                      ? t('vatTransitionPost20250701')
                      : t('vatTransitionPre20250701')}
                  </p>
                </section>
              ) : null}

              {amendedNote ? (
                <section
                  className="rounded-lg border border-border bg-card p-3 space-y-1.5"
                  data-testid="legal-drawer-amendment-note"
                >
                  <h3 className="text-xs font-semibold text-muted-foreground">
                    {t('amendmentHeading')}
                  </h3>
                  <p className="text-xs leading-relaxed text-foreground">{amendedNote}</p>
                </section>
              ) : null}

              {hasDifferentActive && activeCitation ? (
                <section
                  className="rounded-lg border border-primary/30 bg-primary/5 p-3 space-y-2"
                  data-testid="legal-drawer-active-replacement"
                >
                  <div className="space-y-0.5">
                    <h3 className="text-xs font-semibold text-foreground">
                      {status === 'not_yet_effective'
                        ? t('activePredecessorHeading')
                        : t('activeReplacementHeading')}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {activeCitation.shortCode}:{' '}
                      {locale === 'en' ? activeCitation.titleEn : activeCitation.titleVi}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-auto min-h-11 max-w-full whitespace-normal py-2 text-left"
                    onClick={() => handleJumpToCitation(activeCitation.id)}
                    data-testid="legal-drawer-jump-active"
                  >
                    <span>{t('viewActiveCitation', { code: activeCitation.shortCode })}</span>
                    <NavIcon name="chevronRight" className="size-4" />
                  </Button>
                </section>
              ) : null}

              <section className="space-y-1.5 border-t border-border pt-3" data-testid="legal-drawer-source">
                <h3 className="text-xs font-semibold text-muted-foreground">
                  {t('officialSourceHeading')}
                </h3>
                <p className="text-xs font-medium text-foreground">{citation.officialSourceLabel}</p>
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span>{t('referenceCodeLabel')}:</span>
                  <span data-slot="code-text" className="font-mono tabular-nums break-all text-xs">
                    {citation.id}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">{t('offlineNote')}</p>
              </section>
            </SheetBody>

            <SheetFooter>
              <Button
                type="button"
                variant="outline"
                className="h-auto min-h-11 max-w-full whitespace-normal py-2"
                onClick={onClose}
                data-testid="legal-drawer-close-btn"
              >
                {t('closeDrawer')}
              </Button>
            </SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

export interface LegalCitationBadgeProps {
  legalRefId: string | null | undefined;
  asOfDate: string;
  onOpen?: ((resolved: ResolvedLegalCitation, triggerEl: HTMLButtonElement | null) => void) | undefined;
  isOpen?: boolean | undefined;
  drawerId?: string | undefined;
  compact?: boolean | undefined;
  className?: string | undefined;
  'data-testid'?: string | undefined;
}

export function LegalCitationBadge({
  legalRefId,
  asOfDate,
  onOpen,
  isOpen,
  drawerId,
  compact = false,
  className,
  'data-testid': testId,
}: LegalCitationBadgeProps) {
  const t = useTranslations('legalCitation');
  const autoId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [selfOpen, setSelfOpen] = useState(false);

  const normalizedDate = useMemo(() => normalizeAsOfDate(asOfDate), [asOfDate]);
  const resolved = useMemo(
    () => safeResolveLegalCitation(legalRefId, normalizedDate),
    [legalRefId, normalizedDate],
  );

  if (!resolved) return null;

  const controlled = onOpen !== undefined;
  const expanded = controlled ? Boolean(isOpen) : selfOpen;
  const resolvedDrawerId = drawerId ?? `legal-drawer-${autoId}`;

  const handleClick = () => {
    if (controlled) {
      onOpen(resolved, triggerRef.current);
    } else {
      setSelfOpen(true);
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={handleClick}
        aria-expanded={expanded}
        aria-controls={expanded ? resolvedDrawerId : undefined}
        data-legal-ref-id={resolved.citation.id}
        data-legal-status={resolved.status}
        data-testid={testId ?? `legal-citation-badge-${resolved.citation.id}`}
        className={cn(
          'inline-flex min-h-11 max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-border bg-card text-left text-xs font-medium text-foreground whitespace-normal break-words transition-colors motion-reduce:transition-none hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
          compact ? 'px-2 py-1.5' : 'px-2.5 py-2',
          className,
        )}
      >
        <span className="sr-only">{t('badgePrefix')}: </span>
        <NavIcon name="settingsAccounting" className="size-3.5 text-muted-foreground" />
        <span className="min-w-0 break-words">{resolved.citation.shortCode}</span>
        <Badge
          variant={legalStatusBadgeVariant(resolved.status)}
          className={WRAP_BADGE_CLASS}
        >
          {t(`status.${resolved.status}`)}
        </Badge>
      </button>

      {!controlled ? (
        <LegalArticleDrawer
          open={selfOpen}
          onClose={() => setSelfOpen(false)}
          legalRefId={resolved.citation.id}
          asOfDate={normalizedDate}
          drawerId={resolvedDrawerId}
          finalFocus={triggerRef}
        />
      ) : null}
    </>
  );
}
