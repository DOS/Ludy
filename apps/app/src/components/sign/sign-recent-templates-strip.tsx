// SPDX-License-Identifier: AGPL-3.0-only
// Compact "Dùng gần đây" (Recent) quick strip for the eSign Template Picker (#12008).
// Surfaces up to 4 recently updated non-archived templates for 1-click reuse on desktop and mobile (>= 44px targets).
import { useTranslations } from 'use-intl';
import { cn } from '@ludy/ui/lib/utils';

export interface RecentTemplateStripItem {
  readonly id: string;
  readonly title: string;
  readonly roleCount: number;
  readonly fieldCount: number;
}

export interface SignRecentTemplatesStripProps {
  readonly items: readonly RecentTemplateStripItem[];
  readonly selectedId: string | null;
  readonly onSelect: (templateId: string) => void;
}

export function SignRecentTemplatesStrip({
  items,
  selectedId,
  onSelect,
}: SignRecentTemplatesStripProps) {
  const t = useTranslations('sign.templateFilters');

  if (items.length === 0) return null;

  return (
    <section
      aria-label={t('recentRegionLabel')}
      className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-2"
      data-testid="sign-tpl-recent-strip"
    >
      <div className="flex items-center justify-between gap-2 px-0.5">
        <h2 className="text-xs font-semibold text-muted-foreground">{t('recentHeading')}</h2>
      </div>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-1">
        {items.map((item) => {
          const isSelected = item.id === selectedId;
          return (
            <button
              key={item.id}
              type="button"
              aria-current={isSelected ? 'true' : undefined}
              onClick={() => onSelect(item.id)}
              className={cn(
                'flex min-h-11 w-full flex-col justify-center rounded-md border px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1',
                isSelected
                  ? 'border-primary/60 bg-primary/5 text-foreground'
                  : 'border-border bg-card text-foreground hover:bg-muted/50',
              )}
              data-testid={`sign-tpl-recent-item-${item.id}`}
            >
              <span className="w-full truncate text-xs font-medium text-foreground">{item.title}</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {t('recentRoleFields', {
                  roles: String(item.roleCount),
                  fields: String(item.fieldCount),
                })}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
