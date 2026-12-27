// SPDX-License-Identifier: AGPL-3.0-only
// Session-safe 1-click Restore / Discard banner for autosaved ceremony form fields (#12915, Wave 51B Slice 175).
// Responsive across Desktop 1440px and Mobile 375px with >= 44px (min-h-11) touch targets and safe text wrapping.
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';

export interface CeremonyDraftResumeBannerProps {
  readonly fieldCount: number;
  readonly savedAt: number;
  readonly onRestore: () => void;
  readonly onDiscard: () => void;
}

function formatSessionDraftTime(savedAt: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
      month: '2-digit',
      timeZone: 'Asia/Ho_Chi_Minh',
    }).format(new Date(savedAt));
  } catch {
    return new Date(savedAt).toISOString();
  }
}

export function CeremonyDraftResumeBanner({
  fieldCount,
  savedAt,
  onRestore,
  onDiscard,
}: CeremonyDraftResumeBannerProps) {
  const t = useTranslations('sign.ceremony.draftResume');
  const locale = useLocale();

  if (fieldCount <= 0) return null;

  const formattedTime = formatSessionDraftTime(savedAt, locale);

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-primary/30 bg-primary/5 p-3.5 text-foreground sm:flex-row sm:items-center sm:justify-between sm:px-4"
      data-testid="ceremony-draft-resume-banner"
    >
      <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="brand" className="shrink-0">
            {t('badge')}
          </Badge>
          <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{t('title')}</p>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
          {t('summary', { count: String(fieldCount), time: formattedTime })}
        </p>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="default"
          className="h-auto min-h-11 max-w-full whitespace-normal px-3.5 [overflow-wrap:anywhere]"
          onClick={onRestore}
          data-testid="ceremony-draft-resume-restore-btn"
        >
          {t('restoreButton')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-auto min-h-11 max-w-full whitespace-normal px-3.5 [overflow-wrap:anywhere]"
          onClick={onDiscard}
          data-testid="ceremony-draft-resume-discard-btn"
        >
          {t('discardButton')}
        </Button>
      </div>
    </div>
  );
}
