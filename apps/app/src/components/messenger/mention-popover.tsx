// SPDX-License-Identifier: AGPL-3.0-only
// Unified @mention autocomplete popover for Ludy Chat (MessengerComposer, #13436, Refs #13378).
// Renders two accessible groups (Teammates and AI Coworkers) inside a role="listbox" overlay
// with full keyboard active-descendant support, >= 44px mobile touch targets, and Light/Dark OKLCH tokens.
import { useEffect, useRef } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { cn } from '@ludy/ui/lib/utils';
import type { AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import {
  coworkerAvatarTone,
  coworkerInitial,
  humanInitials,
  type MentionCandidateGroups,
  type UnifiedMentionCandidate,
} from '../../lib/messenger-mentions.ts';

export interface MessengerMentionPopoverProps {
  listboxId: string;
  groups: MentionCandidateGroups;
  activeIndex: number;
  query: string;
  aiStatus: AiAvailabilityStatus;
  canUseVy: boolean;
  permissionsLoaded: boolean;
  onSelect: (candidate: UnifiedMentionCandidate) => void;
  onHighlight: (flatIndex: number) => void;
  testIdPrefix?: string;
}

export function MessengerMentionPopover({
  listboxId,
  groups,
  activeIndex,
  query,
  aiStatus,
  canUseVy,
  permissionsLoaded,
  onSelect,
  onHighlight,
  testIdPrefix = 'messenger-mention',
}: MessengerMentionPopoverProps) {
  const t = useTranslations('messenger.mentions');
  const tRole = useTranslations('messenger.coworkers.roles');

  const hasHumans = groups.humans.length > 0;
  const hasCoworkers = groups.coworkers.length > 0;
  const isEmpty = !hasHumans && !hasCoworkers;
  const aiOff = aiStatus === 'off';
  const aiBudgetStop = aiStatus === 'budgetStop';
  const noAiPermission = permissionsLoaded && !canUseVy;

  const coworkerOffset = groups.humans.length;
  const optionRefs = useRef<Map<number, HTMLButtonElement>>(new Map());

  useEffect(() => {
    const activeEl = optionRefs.current.get(activeIndex);
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, groups.flat.length]);

  return (
    <div
      id={listboxId}
      role="listbox"
      aria-label={t('listboxLabel')}
      data-testid={`${testIdPrefix}-popover`}
      className="absolute right-0 bottom-full left-0 z-30 mb-1.5 max-h-72 overflow-y-auto rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-sm"
    >
      {isEmpty ? (
        <p
          className="px-2.5 py-3 text-center text-xs text-muted-foreground"
          data-testid={`${testIdPrefix}-empty`}
        >
          {query.trim().length > 0 ? t('noMatches', { query }) : t('empty')}
        </p>
      ) : (
        <div className="space-y-1.5">
          {hasHumans ? (
            <div role="group" aria-label={t('teammatesGroup')} data-testid={`${testIdPrefix}-group-humans`}>
              <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
                {t('teammatesGroup')}
              </div>
              <div className="space-y-0.5">
                {groups.humans.map((human, idx) => {
                  const isActive = idx === activeIndex;
                  const optionId = `${listboxId}-opt-${human.id}`;
                  return (
                    <button
                      key={human.id}
                      ref={(el) => {
                        if (el) optionRefs.current.set(idx, el);
                        else optionRefs.current.delete(idx);
                      }}
                      id={optionId}
                      type="button"
                      tabIndex={-1}
                      role="option"
                      aria-selected={isActive}
                      data-testid={`${testIdPrefix}-option-${human.id}`}
                      className={cn(
                        'flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors motion-reduce:transition-none md:min-h-9',
                        isActive
                          ? 'bg-accent font-medium text-accent-foreground'
                          : 'text-popover-foreground hover:bg-muted/70',
                      )}
                      onMouseDown={(e) => {
                        e.preventDefault();
                      }}
                      onMouseEnter={() => onHighlight(idx)}
                      onClick={() => onSelect(human)}
                    >
                      <span
                        aria-hidden="true"
                        className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-secondary text-xs font-semibold text-secondary-foreground"
                      >
                        {humanInitials(human.displayName)}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{human.displayName}</span>
                      {human.isSelf ? (
                        <Badge variant="outline" className="shrink-0 text-xs font-normal">
                          {t('youBadge')}
                        </Badge>
                      ) : human.role === 'owner' ? (
                        <Badge variant="outline" className="shrink-0 text-xs font-normal">
                          {t('channelOwnerBadge')}
                        </Badge>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {hasHumans && hasCoworkers ? <div className="my-1 h-px bg-border/70" aria-hidden="true" /> : null}

          {hasCoworkers ? (
            <div role="group" aria-label={t('coworkersGroup')} data-testid={`${testIdPrefix}-group-coworkers`}>
              <div className="flex items-center justify-between gap-2 px-2 py-1">
                <span className="text-xs font-medium text-muted-foreground">{t('coworkersGroup')}</span>
                {aiOff ? (
                  <Badge variant="outline" className="text-xs font-normal">
                    {t('aiOffBadge')}
                  </Badge>
                ) : aiBudgetStop ? (
                  <Badge variant="warning" className="text-xs font-normal">
                    {t('aiBudgetBadge')}
                  </Badge>
                ) : noAiPermission ? (
                  <Badge variant="outline" className="text-xs font-normal">
                    {t('noPermissionBadge')}
                  </Badge>
                ) : null}
              </div>
              <div className="space-y-0.5">
                {groups.coworkers.map((cw, idx) => {
                  const flatIndex = coworkerOffset + idx;
                  const isActive = flatIndex === activeIndex;
                  const optionId = `${listboxId}-opt-${cw.id}`;
                  const roleSubtitle = tRole(cw.coworkerKey);
                  return (
                    <button
                      key={cw.id}
                      ref={(el) => {
                        if (el) optionRefs.current.set(flatIndex, el);
                        else optionRefs.current.delete(flatIndex);
                      }}
                      id={optionId}
                      type="button"
                      tabIndex={-1}
                      role="option"
                      aria-selected={isActive}
                      data-testid={`${testIdPrefix}-option-${cw.id}`}
                      className={cn(
                        'flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors motion-reduce:transition-none md:min-h-9',
                        isActive
                          ? 'bg-accent text-accent-foreground'
                          : 'text-popover-foreground hover:bg-muted/70',
                      )}
                      onMouseDown={(e) => {
                        e.preventDefault();
                      }}
                      onMouseEnter={() => onHighlight(flatIndex)}
                      onClick={() => onSelect(cw)}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          'inline-flex size-7 shrink-0 items-center justify-center rounded-full border text-xs font-semibold',
                          coworkerAvatarTone(cw.coworkerKey),
                        )}
                      >
                        {coworkerInitial(cw.displayName, cw.coworkerKey)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-foreground">@{cw.displayName}</span>
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">{roleSubtitle}</span>
                      </span>
                      {cw.readiness === 'unhired' ? (
                        <Badge
                          variant="warning"
                          className="shrink-0 text-xs font-normal"
                          data-testid={`${testIdPrefix}-unhired-${cw.coworkerKey}`}
                        >
                          {t('notHiredBadge')}
                        </Badge>
                      ) : cw.readiness === 'disabled' ? (
                        <Badge
                          variant="outline"
                          className="shrink-0 text-xs font-normal"
                          data-testid={`${testIdPrefix}-disabled-${cw.coworkerKey}`}
                        >
                          {t('disabledBadge')}
                        </Badge>
                      ) : (
                        <Badge variant="proposal" className="shrink-0 text-xs font-normal">
                          {t('aiBadge')}
                        </Badge>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
