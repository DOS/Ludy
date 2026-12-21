// SPDX-License-Identifier: AGPL-3.0-only
// Calm 1-glance Workspace Readiness Checklist bar for /$slug/sign/settings (Slice 93, #8994).
// Shows X/5 progress, deduplicated 1-click jump pills to incomplete tabs, and a deterministic
// 1-line coworker setup tip (100% AI-off).
import { COWORKER_ROSTER } from '@ludy/kernel-contract';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { cn } from '@ludy/ui/lib/utils';
import type {
  SignSettingsReadinessItemId,
  SignSettingsReadinessResult,
  SignSettingsTabKind,
} from '../../lib/sign-settings-readiness.ts';

export interface SignSettingsReadinessBarProps {
  readonly readiness: SignSettingsReadinessResult;
  readonly activeTabKind?: SignSettingsTabKind | null | undefined;
  readonly onJumpToTab: (tabKind: SignSettingsTabKind) => void;
  readonly isReadOnly?: boolean | undefined;
  readonly coworkerName?: string | undefined;
  readonly resetKey?: string | null | undefined;
}

const TAB_SHORT_KEY: Readonly<
  Record<
    SignSettingsTabKind,
    | 'tabShortBranding'
    | 'tabShortReminders'
    | 'tabShortProfiles'
    | 'tabShortDeposit'
    | 'tabShortPlaybook'
    | 'tabShortApiKeys'
    | 'tabShortCa'
    | 'tabShortWebhooks'
  >
> = {
  branding: 'tabShortBranding',
  reminders: 'tabShortReminders',
  profiles: 'tabShortProfiles',
  deposit: 'tabShortDeposit',
  playbook: 'tabShortPlaybook',
  'api-keys': 'tabShortApiKeys',
  ca: 'tabShortCa',
  webhooks: 'tabShortWebhooks',
};

const CHECK_LABEL_KEY: Readonly<
  Record<
    SignSettingsReadinessItemId,
    'checkSignature' | 'checkStamp' | 'checkBranding' | 'checkGuardrails' | 'checkAutomation'
  >
> = {
  signature: 'checkSignature',
  stamp: 'checkStamp',
  branding: 'checkBranding',
  guardrails: 'checkGuardrails',
  automation: 'checkAutomation',
};

export function SignSettingsReadinessBar({
  readiness,
  activeTabKind = null,
  onJumpToTab,
  isReadOnly = false,
  coworkerName,
  resetKey = null,
}: SignSettingsReadinessBarProps) {
  const t = useTranslations('sign.settingsHub');
  const prevResetKeyRef = useRef(resetKey);
  const [announcement, setAnnouncement] = useState('');

  const resolvedCoworkerName = coworkerName?.trim() || COWORKER_ROSTER.gm;

  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    setAnnouncement('');
  }, [resetKey]);

  const jumpTargets: Array<{ kind: SignSettingsTabKind; itemId: SignSettingsReadinessItemId }> = [];
  const seenKinds = new Set<SignSettingsTabKind>();
  for (const item of readiness.items) {
    if (item.done || !item.accessible) continue;
    if (seenKinds.has(item.targetTabKind)) continue;
    seenKinds.add(item.targetTabKind);
    jumpTargets.push({ kind: item.targetTabKind, itemId: item.id });
  }

  const allDone = readiness.completedCount >= readiness.totalCount && readiness.totalCount > 0;

  const handleJump = (kind: SignSettingsTabKind) => {
    const tabLabel = t(TAB_SHORT_KEY[kind]);
    setAnnouncement(t('announceJumped', { tab: tabLabel }));
    onJumpToTab(kind);
  };

  const tipText = allDone
    ? t('tipAllReady', { name: resolvedCoworkerName })
    : readiness.nextRecommendedTab
      ? t('tipNextStep', {
          name: resolvedCoworkerName,
          step: t(TAB_SHORT_KEY[readiness.nextRecommendedTab]),
        })
      : t('tipReadOnly', { name: resolvedCoworkerName });

  return (
    <section
      aria-label={t('readinessRegionLabel')}
      data-testid="sign-settings-readiness-bar"
      className="space-y-2.5 rounded-lg border border-border bg-card px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-sm font-medium text-foreground">{t('readinessTitle')}</span>
          <Badge
            variant={allDone ? 'success' : 'secondary'}
            data-testid="sign-settings-readiness-count"
          >
            {t('readinessCount', {
              done: String(readiness.completedCount),
              total: String(readiness.totalCount),
            })}
          </Badge>
          <div
            role="progressbar"
            aria-label={t('readinessProgressLabel')}
            aria-valuenow={readiness.completedCount}
            aria-valuemin={0}
            aria-valuemax={readiness.totalCount}
            className="h-1.5 w-24 overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary motion-safe:transition-[width]"
              style={{ width: `${readiness.percent}%` }}
            />
          </div>
        </div>

        {isReadOnly ? (
          <Badge variant="outline" data-testid="sign-settings-readiness-readonly">
            {t('readOnlyBadge')}
          </Badge>
        ) : null}
      </div>

      {allDone ? (
        <p
          className="text-xs font-medium text-foreground"
          data-testid="sign-settings-readiness-complete"
        >
          {t('allCompleteLabel')}
        </p>
      ) : jumpTargets.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="sign-settings-readiness-jumps">
          {jumpTargets.map(({ kind, itemId }) => {
            const isActive = activeTabKind === kind;
            return (
              <button
                key={kind}
                type="button"
                onClick={() => handleJump(kind)}
                data-testid={`sign-settings-readiness-jump-${kind}`}
                className={cn(
                  'inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none sm:min-h-8 sm:px-2.5 sm:py-1',
                  isActive
                    ? 'border-primary bg-primary/10 text-foreground'
                    : 'border-border bg-background text-muted-foreground hover:border-foreground/30 hover:text-foreground',
                )}
              >
                <span aria-hidden="true" className="size-1.5 rounded-full bg-primary/70" />
                <span>{t(CHECK_LABEL_KEY[itemId])}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <p className="text-xs text-muted-foreground" data-testid="sign-settings-readiness-tip">
        {tipText}
      </p>

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="sign-settings-readiness-live"
      >
        {announcement}
      </div>
    </section>
  );
}
