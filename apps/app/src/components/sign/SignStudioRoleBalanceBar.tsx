// SPDX-License-Identifier: AGPL-3.0-only
// Compact sticky horizontal Role Color Legend & Per-Signer Field Balance Bar for Prepare Studio (#12409).
// Works 100% deterministically with AI off alongside optional Vy field proposals.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { cn } from '@ludy/ui/lib/utils';
import { signerChipStyle } from '../../lib/sign-fields.ts';
import {
  computeStudioRoleBalance,
  type StudioRoleBalanceEntry,
  type StudioRoleBalanceFieldInput,
  type StudioRoleBalanceSignerInput,
} from '../../features/sign/studio-role-balance.ts';

export interface SignStudioRoleBalanceBarProps {
  readonly signers: readonly StudioRoleBalanceSignerInput[];
  readonly fields: readonly StudioRoleBalanceFieldInput[];
  readonly activeDocFields?: readonly StudioRoleBalanceFieldInput[] | undefined;
  readonly activeSignerId: string | null;
  readonly onSelectRole: (entry: StudioRoleBalanceEntry) => void;
  readonly className?: string | undefined;
}

export function SignStudioRoleBalanceBar({
  signers,
  fields,
  activeDocFields,
  activeSignerId,
  onSelectRole,
  className,
}: SignStudioRoleBalanceBarProps) {
  const t = useTranslations('sign.prepareStudio.roleBalance');
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const chipRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const balance = useMemo(
    () =>
      computeStudioRoleBalance({
        signers,
        fields,
        ...(activeDocFields !== undefined ? { activeDocFields } : {}),
      }),
    [signers, fields, activeDocFields],
  );

  const [focusedSignerId, setFocusedSignerId] = useState<string | null>(
    () => activeSignerId ?? balance.assignableEntries[0]?.signerId ?? null,
  );

  // Keep roving tab stop synchronized with activeSignerId or the first assignable chip.
  useEffect(() => {
    const assignableIds = new Set(balance.assignableEntries.map((entry) => entry.signerId));
    if (activeSignerId && assignableIds.has(activeSignerId)) {
      setFocusedSignerId(activeSignerId);
      return;
    }
    setFocusedSignerId((prev) => {
      if (prev && assignableIds.has(prev)) return prev;
      return balance.assignableEntries[0]?.signerId ?? null;
    });
  }, [activeSignerId, balance.assignableEntries]);

  if (balance.entries.length === 0) {
    return null;
  }

  const hasSignerRole = balance.assignableEntries.some((entry) => entry.signerRole === 'signer');
  const resolvedTabStopId =
    focusedSignerId && balance.assignableEntries.some((entry) => entry.signerId === focusedSignerId)
      ? focusedSignerId
      : (balance.assignableEntries[0]?.signerId ?? null);

  const handleToolbarKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = balance.assignableEntries;
    if (items.length <= 1) return;

    const isRtl =
      typeof window !== 'undefined' &&
      typeof window.getComputedStyle === 'function' &&
      toolbarRef.current instanceof Element &&
      window.getComputedStyle(toolbarRef.current).direction === 'rtl';

    let nextIndex: number | null = null;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const currentId =
      items.find((item) => chipRefs.current.get(item.signerId) === activeEl)?.signerId ??
      resolvedTabStopId;
    const currentIndex = Math.max(
      0,
      items.findIndex((item) => item.signerId === currentId),
    );

    if (event.key === 'ArrowRight') {
      const delta = isRtl ? -1 : 1;
      nextIndex = (currentIndex + delta + items.length) % items.length;
    } else if (event.key === 'ArrowLeft') {
      const delta = isRtl ? 1 : -1;
      nextIndex = (currentIndex + delta + items.length) % items.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = items.length - 1;
    }

    if (nextIndex === null) return;
    const nextEntry = items[nextIndex];
    if (!nextEntry) return;
    event.preventDefault();
    setFocusedSignerId(nextEntry.signerId);
    chipRefs.current.get(nextEntry.signerId)?.focus();
  };

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-orientation="horizontal"
      aria-label={t('toolbarLabel')}
      data-testid="studio-role-balance-bar"
      onKeyDown={handleToolbarKeyDown}
      className={cn(
        'sticky top-0 z-30 mb-3 flex items-center gap-2 overflow-x-auto rounded-lg border border-border bg-card/95 px-2.5 py-1.5 shadow-xs backdrop-blur-xs snap-x snap-proximity [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        className,
      )}
    >
      {hasSignerRole ? (
        <Badge
          variant={balance.warningCount > 0 ? 'warning' : 'success'}
          className="shrink-0 whitespace-nowrap text-xs tabular-nums"
          data-testid="studio-role-balance-summary"
        >
          {balance.warningCount > 0
            ? t('missingBadge', { count: balance.warningCount })
            : t('readyBadge')}
        </Badge>
      ) : null}

      {balance.assignableEntries.length > 0 ? (
        <div className="flex shrink-0 items-center gap-1.5">
          {balance.assignableEntries.map((entry) => {
            const palette = signerChipStyle(entry.colorIndex);
            const isActive = entry.signerId === activeSignerId;
            const tabIndexProp = entry.signerId === resolvedTabStopId ? 0 : -1;

            return (
              <button
                key={entry.signerId}
                ref={(el) => {
                  if (el) {
                    chipRefs.current.set(entry.signerId, el);
                  } else {
                    chipRefs.current.delete(entry.signerId);
                  }
                }}
                type="button"
                tabIndex={tabIndexProp}
                aria-pressed={isActive}
                data-testid={`role-balance-chip-${entry.signerId}`}
                data-role={entry.signerRole}
                data-warning={entry.hasZeroFieldWarning ? 'true' : 'false'}
                data-field-count={String(entry.totalFields)}
                onFocus={() => setFocusedSignerId(entry.signerId)}
                onClick={() => onSelectRole(entry)}
                className={cn(
                  'inline-flex min-h-11 min-w-11 shrink-0 snap-start items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium text-foreground motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                  'aria-pressed:font-semibold',
                  isActive
                    ? cn(
                        palette.border,
                        palette.fill,
                        entry.hasZeroFieldWarning
                          ? 'ring-2 ring-warning/60'
                          : 'ring-1 ring-inset ring-ring/40',
                      )
                    : entry.hasZeroFieldWarning
                      ? 'border-warning/60 bg-warning/10 [@media(hover:hover)]:hover:bg-warning/15'
                      : 'border-border bg-background [@media(hover:hover)]:hover:bg-muted/60',
                )}
              >
                <span
                  aria-hidden="true"
                  data-testid={`role-balance-dot-${entry.signerId}`}
                  className={cn('size-2.5 shrink-0 rounded-full', palette.dot)}
                />
                <span className="max-w-36 truncate">{entry.name}</span>
                {entry.signerRole === 'approver' ? (
                  <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-xs">
                    {t('approverRoleTag')}
                  </Badge>
                ) : null}
                <Badge
                  variant="secondary"
                  className="shrink-0 px-1.5 py-0 text-xs tabular-nums"
                  data-testid={`role-balance-count-${entry.signerId}`}
                >
                  {t('fieldCount', { count: entry.totalFields })}
                </Badge>
                {entry.hasZeroFieldWarning ? (
                  <Badge
                    variant="warning"
                    className="shrink-0 px-1.5 py-0 text-xs"
                    data-testid={`role-balance-warning-${entry.signerId}`}
                  >
                    {t('missingFieldChip')}
                  </Badge>
                ) : null}
                <span className="sr-only">
                  {entry.firstFieldPage !== null
                    ? `, ${t('jumpHint', { page: String(entry.firstFieldPage) })}`
                    : `, ${t('selectHint')}`}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {balance.ccEntries.length > 0 ? (
        <>
          {balance.assignableEntries.length > 0 ? (
            <span
              role="separator"
              aria-orientation="vertical"
              className="h-5 shrink-0 border-l border-border"
            />
          ) : null}
          <div className="flex shrink-0 items-center gap-1.5" data-testid="studio-role-balance-cc-group">
            {balance.ccEntries.map((entry) => {
              const palette = signerChipStyle(entry.colorIndex);
              return (
                <span
                  key={entry.signerId}
                  data-testid={`role-balance-cc-${entry.signerId}`}
                  data-role="cc"
                  data-warning="false"
                  className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground"
                >
                  <span
                    aria-hidden="true"
                    data-testid={`role-balance-dot-${entry.signerId}`}
                    className={cn('size-2 shrink-0 rounded-full', palette.dot)}
                  />
                  <span className="max-w-32 truncate">{entry.name}</span>
                  <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-xs">
                    {t('ccRoleTag')}
                  </Badge>
                </span>
              );
            })}
          </div>
        </>
      ) : null}
    </div>
  );
}
