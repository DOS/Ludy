// SPDX-License-Identifier: AGPL-3.0-only
// Checklist card for selecting which pages/accounts from a multi-account OAuth grant to connect (#9012).
// Brand-new candidates start unchecked so dozens of unwanted pages are never imported in one click.
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { OAUTH_MAX_ACCOUNTS_PER_GRANT } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { ErrorText } from './ui.tsx';

export interface OAuthPickerCandidate {
  externalAccountId: string;
  displayName: string;
  alreadyConnected: boolean;
}

export function filterOAuthCandidates(candidates: readonly OAuthPickerCandidate[], query: string): OAuthPickerCandidate[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...candidates];
  return candidates.filter((c) => c.displayName.toLowerCase().includes(needle));
}

export function SocialOAuthPicker({
  candidates,
  skipped = 0,
  slug,
  pending,
  error,
  onSubmit,
}: {
  candidates: readonly OAuthPickerCandidate[];
  skipped?: number;
  slug: string | null;
  pending: boolean;
  error: string | null;
  onSubmit: (externalAccountIds: string[]) => void;
}) {
  const t = useTranslations('social');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const visible = useMemo(() => filterOAuthCandidates(candidates, search), [candidates, search]);

  const toggle = (id: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const selectAllVisible = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const c of visible) next.add(c.externalAccountId);
      return next;
    });
  };

  const clearAll = () => {
    setSelected(new Set());
  };

  const handleConfirm = () => {
    if (selected.size === 0 || pending) return;
    const orderedIds = candidates.filter((c) => selected.has(c.externalAccountId)).map((c) => c.externalAccountId);
    onSubmit(orderedIds);
  };

  return (
    <div className="space-y-4" data-testid="oauth-account-picker">
      <p className="text-sm text-muted-foreground">{t('oauthPickerHint')}</p>
      {skipped > 0 && (
        <p className="text-xs text-muted-foreground">{t('oauthSkipped', { count: skipped, max: OAUTH_MAX_ACCOUNTS_PER_GRANT })}</p>
      )}
      <Input
        type="search"
        value={search}
        disabled={pending}
        onChange={(e) => setSearch(e.target.value)}
        placeholder={t('oauthPickerSearchPlaceholder')}
        aria-label={t('oauthPickerSearchLabel')}
        data-testid="oauth-picker-search"
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            disabled={pending || visible.length === 0}
            onClick={selectAllVisible}
            data-testid="oauth-picker-select-all"
          >
            {t('oauthPickerSelectAllVisible')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="max-md:min-h-11"
            disabled={pending || selected.size === 0}
            onClick={clearAll}
            data-testid="oauth-picker-clear"
          >
            {t('oauthPickerClearAll')}
          </Button>
        </div>
        <span className="text-xs text-muted-foreground" data-testid="oauth-picker-count">
          {t('oauthPickerCount', { selected: selected.size, total: candidates.length })}
        </span>
      </div>

      {visible.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-4 text-center text-sm text-muted-foreground" data-testid="oauth-picker-empty">
          {t('oauthPickerNoMatch')}
        </p>
      ) : (
        <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1" role="group" aria-label={t('oauthPickerHint')}>
          {visible.map((candidate) => {
            const isChecked = selected.has(candidate.externalAccountId);
            return (
              <label
                key={candidate.externalAccountId}
                className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-lg border border-border px-3 py-2 text-sm hover:bg-muted/50"
                data-testid={`oauth-picker-row-${candidate.externalAccountId}`}
              >
                <span className="flex min-w-0 items-center gap-3">
                  <Checkbox
                    checked={isChecked}
                    disabled={pending}
                    onCheckedChange={(checked) => toggle(candidate.externalAccountId, checked === true)}
                  />
                  <span className="truncate font-medium text-foreground">{candidate.displayName}</span>
                </span>
                {candidate.alreadyConnected && (
                  <Badge variant="secondary" className="shrink-0">
                    {t('oauthPickerAlreadyConnected')}
                  </Badge>
                )}
              </label>
            );
          })}
        </div>
      )}

      {error && <ErrorText>{error}</ErrorText>}

      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        {slug ? (
          <Link
            to="/$slug/social/channels"
            params={{ slug }}
            className="inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline"
            data-testid="oauth-picker-cancel"
          >
            {t('oauthPickerCancel')}
          </Link>
        ) : (
          <Link
            to="/"
            className="inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline"
            data-testid="oauth-picker-cancel"
          >
            {t('oauthPickerCancel')}
          </Link>
        )}
        <Button
          type="button"
          className="min-h-11"
          loading={pending}
          disabled={selected.size === 0}
          onClick={handleConfirm}
          data-testid="oauth-picker-submit"
        >
          {t('oauthPickerSubmit', { count: selected.size })}
        </Button>
      </div>
    </div>
  );
}
