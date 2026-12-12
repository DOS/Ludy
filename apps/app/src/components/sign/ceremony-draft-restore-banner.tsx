// SPDX-License-Identifier: AGPL-3.0-only
// Compact 1-tap restore/discard banner for client-side ceremony drafts (#8118, Slice 57).
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';

export interface CeremonyDraftRestoreBannerProps {
  fieldCount: number;
  savedAt: number;
  onRestore: () => void;
  onDiscard: () => void;
}

function formatDraftTimestamp(savedAt: number, locale: string): string {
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

export function CeremonyDraftRestoreBanner({
  fieldCount,
  savedAt,
  onRestore,
  onDiscard,
}: CeremonyDraftRestoreBannerProps) {
  const t = useTranslations('sign.ceremonyDraft');
  const locale = useLocale();

  if (fieldCount <= 0) return null;

  const formattedTime = formatDraftTimestamp(savedAt, locale);

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex flex-col gap-3 rounded-xl border border-primary/30 bg-primary/5 p-3.5 text-foreground sm:flex-row sm:items-center sm:justify-between sm:px-4"
      data-testid="ceremony-draft-restore-banner"
    >
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="brand" className="shrink-0">
            {t('badge')}
          </Badge>
          <p className="text-sm font-medium text-foreground">{t('title')}</p>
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
          className="max-md:min-h-11"
          onClick={onRestore}
          data-testid="ceremony-draft-restore-btn"
        >
          {t('restoreButton')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          onClick={onDiscard}
          data-testid="ceremony-draft-discard-btn"
        >
          {t('discardButton')}
        </Button>
      </div>
    </div>
  );
}
