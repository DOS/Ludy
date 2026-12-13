// SPDX-License-Identifier: AGPL-3.0-only
// Automatic Table of Contents panel for the Notes Right Inspector (Wave 18A Slice 1, Refs #8532, Refs #8531).
import { useMemo } from 'react';
import { useTranslations } from 'use-intl';
import { cn } from '@ludy/ui/lib/utils';
import { extractMarkdownHeadings, type NoteTocHeading } from '../../lib/note-toc.ts';

const INDENT_CLASS: Record<1 | 2 | 3, string> = {
  1: 'pl-1.5 font-medium',
  2: 'pl-4',
  3: 'pl-6 text-muted-foreground',
};

export function NoteTocPanel({
  body,
  headingIdPrefix = 'note-heading',
  onJumpToHeading,
}: {
  body: string;
  headingIdPrefix?: string | undefined;
  onJumpToHeading?: ((heading: NoteTocHeading) => void) | undefined;
}) {
  const t = useTranslations('notes');
  const headings = useMemo(() => extractMarkdownHeadings(body, headingIdPrefix), [body, headingIdPrefix]);

  return (
    <section aria-label={t('toc.title')} data-testid="note-toc" className="space-y-2 rounded-lg border border-border p-3 text-sm">
      <h3 className="text-xs font-semibold text-foreground">
        {t('toc.title')} {headings.length > 0 ? `(${headings.length})` : ''}
      </h3>
      {headings.length === 0 ? (
        <p className="text-xs text-subtle-foreground">{t('toc.empty')}</p>
      ) : (
        <nav aria-label={t('toc.navLabel')}>
          <ul className="space-y-0.5">
            {headings.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => onJumpToHeading?.(item)}
                  aria-label={t('toc.jumpTo', { heading: item.text })}
                  data-testid="note-toc-item"
                  data-heading-level={item.level}
                  className={cn(
                    'flex w-full items-center rounded px-1.5 py-1 text-left text-xs text-foreground transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11',
                    INDENT_CLASS[item.level],
                  )}
                >
                  <span className="truncate">{item.text}</span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </section>
  );
}
