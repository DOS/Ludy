// SPDX-License-Identifier: AGPL-3.0-only
// Instant client-side quick-search & Vietnam Tax Code (MST) lookup bar for eSign Envelopes (#12810).
// 100% deterministic / AI-off, >= 44px touch targets, [overflow-wrap:anywhere], Desktop 1440px & Mobile 375px.
import { useId, useRef } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { cn } from '@ludy/ui/lib/utils';
import { classifyEnvelopeSearchQuery } from '../../features/sign/envelope-mst-search.ts';

export interface EnvelopeMstSearchBarProps {
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly matchCount: number;
  readonly totalCount: number;
  readonly onClear?: (() => void) | undefined;
  readonly className?: string | undefined;
}

export function EnvelopeMstSearchBar({
  query,
  onQueryChange,
  matchCount,
  totalCount,
  onClear,
  className,
}: EnvelopeMstSearchBarProps) {
  const t = useTranslations('sign.mstSearch');
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const classified = classifyEnvelopeSearchQuery(query);
  const hasQuery = !classified.isEmpty;

  const handleClear = () => {
    if (onClear) {
      onClear();
    } else {
      onQueryChange('');
    }
    inputRef.current?.focus();
  };

  return (
    <div
      role="search"
      aria-label={t('inputLabel')}
      data-testid="sign-mst-search-bar"
      className={cn(
        'flex flex-col gap-2 border-b border-border bg-muted/10 px-4 py-2.5 sm:flex-row sm:items-center',
        className,
      )}
    >
      <div className="relative min-w-0 flex-1">
        <label htmlFor={inputId} className="sr-only">
          {t('inputLabel')}
        </label>
        <Input
          ref={inputRef}
          id={inputId}
          type="search"
          value={query}
          placeholder={t('placeholder')}
          aria-label={t('inputLabel')}
          data-testid="sign-mst-search-input"
          className="min-h-11 bg-background text-sm [overflow-wrap:anywhere]"
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && hasQuery) {
              event.preventDefault();
              handleClear();
            }
          }}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
        {classified.isMstQuery && classified.normalizedMst ? (
          <Badge
            variant="outline"
            data-testid="sign-mst-search-normalized-badge"
            className="font-mono text-xs tabular-nums [overflow-wrap:anywhere]"
          >
            {t('normalizedMstBadge', { mst: classified.normalizedMst })}
          </Badge>
        ) : null}

        <Badge
          variant={hasQuery ? (matchCount === 0 ? 'destructive' : 'secondary') : 'outline'}
          data-testid="sign-mst-search-count"
          className="tabular-nums [overflow-wrap:anywhere]"
        >
          {hasQuery
            ? t('matchCount', { matched: String(matchCount), total: String(totalCount) })
            : t('totalCount', { total: String(totalCount) })}
        </Badge>

        {hasQuery ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="sign-mst-search-clear"
            className="min-h-11 shrink-0 whitespace-nowrap px-3 text-muted-foreground hover:text-foreground"
            onClick={handleClear}
          >
            {t('clearButton')}
          </Button>
        ) : null}
      </div>

      <span className="sr-only" aria-live="polite" data-testid="sign-mst-search-live">
        {hasQuery
          ? t('announceMatches', { matched: String(matchCount), total: String(totalCount) })
          : ''}
      </span>
    </div>
  );
}

export interface EnvelopeMstSearchEmptyCardProps {
  readonly query: string;
  readonly onReset: () => void;
  readonly className?: string | undefined;
}

export function EnvelopeMstSearchEmptyCard({
  query,
  onReset,
  className,
}: EnvelopeMstSearchEmptyCardProps) {
  const t = useTranslations('sign.mstSearch');
  const trimmed = query.trim();

  return (
    <div
      role="status"
      data-testid="sign-mst-search-empty"
      className={cn(
        'flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border bg-card px-4 py-8 text-center',
        className,
      )}
    >
      <div className="max-w-md space-y-1.5">
        <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
          {t('emptyTitle', { query: trimmed })}
        </p>
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {t('emptyHint')}
        </p>
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="sign-mst-search-empty-reset"
        className="min-h-11 px-4"
        onClick={onReset}
      >
        {t('emptyResetButton')}
      </Button>
    </div>
  );
}
