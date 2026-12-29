// SPDX-License-Identifier: AGPL-3.0-only
// Mini profile card popover triggered by clicking a sender avatar or name in Ludy Messenger (#13782).
import { Link } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import type { MessengerCoworkerKey } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { UserAvatar } from './user-avatar.tsx';

export interface MessengerProfileSubject {
  readonly kind: 'human' | 'coworker' | 'app' | 'system';
  readonly id: string;
  readonly userId?: string | null | undefined;
  readonly displayName: string;
  readonly subtitle?: string | null | undefined;
  readonly email?: string | null | undefined;
  readonly avatarFileId?: string | null | undefined;
  readonly avatarUrl?: string | null | undefined;
  readonly avatarDataUrl?: string | null | undefined;
  readonly isMe?: boolean | undefined;
  readonly isAi?: boolean | undefined;
  readonly coworkerKey?: MessengerCoworkerKey | undefined;
  readonly roleLabel?: string | null | undefined;
  readonly canDirectMessage?: boolean | undefined;
  readonly online?: boolean | null | undefined;
  readonly joinedAt?: string | null | undefined;
}

export interface MessengerProfilePopoverProps {
  slug: string;
  subject: MessengerProfileSubject;
  triggerLabel: string;
  triggerClassName?: string | undefined;
  triggerTestId?: string | undefined;
  side?: 'right' | 'bottom' | 'left' | 'top' | undefined;
  align?: 'start' | 'center' | 'end' | undefined;
  onStartDm?: ((userId: string) => void) | undefined;
  onOpenFullProfile?: ((subject: MessengerProfileSubject) => void) | undefined;
  children: ReactNode;
}

export function MessengerProfilePopover({
  slug,
  subject,
  triggerLabel,
  triggerClassName,
  triggerTestId,
  side = 'right',
  align = 'start',
  onStartDm,
  onOpenFullProfile,
  children,
}: MessengerProfilePopoverProps) {
  const t = useTranslations('messenger.profile');
  const [open, setOpen] = useState(false);

  const canDm =
    subject.kind === 'human' &&
    !subject.isMe &&
    Boolean(subject.canDirectMessage && onStartDm);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={triggerLabel}
            className={cn(
              'cursor-pointer rounded-lg text-left focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
              triggerClassName,
            )}
            data-testid={triggerTestId}
          />
        }
      >
        {children}
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        sideOffset={8}
        className="w-[292px] overflow-hidden rounded-xl border-border/80 p-0 shadow-sm"
        data-testid={`messenger-profile-popover-${subject.id}`}
      >
        <div className="space-y-3 p-4">
          <div className="flex items-start gap-3">
            <UserAvatar
              name={subject.displayName}
              seed={subject.id}
              userId={subject.kind === 'human' ? (subject.userId ?? subject.id) : undefined}
              orgSlug={slug}
              avatarFileId={subject.kind === 'human' ? subject.avatarFileId : undefined}
              avatarUrl={subject.avatarUrl}
              avatarDataUrl={subject.avatarDataUrl}
              size="lg"
              rounded="xl"
              isAi={subject.isAi}
              coworkerKey={subject.coworkerKey}
              isApp={subject.kind === 'app'}
              isSystem={subject.kind === 'system'}
              online={subject.online}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <p className="truncate text-sm font-semibold text-foreground">
                  {subject.displayName}
                </p>
                {subject.isAi ? (
                  <Badge variant="proposal" className="shrink-0 px-1.5 py-0 text-xs">
                    {t('aiBadge')}
                  </Badge>
                ) : null}
              </div>
              {subject.subtitle ? (
                <p className="mt-0.5 truncate text-xs text-muted-foreground">{subject.subtitle}</p>
              ) : null}
              {subject.roleLabel && subject.roleLabel !== subject.subtitle ? (
                <p className="mt-0.5 truncate text-xs text-muted-foreground">{subject.roleLabel}</p>
              ) : null}
              {typeof subject.online === 'boolean' ? (
                <p className="mt-1 inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'size-1.5 rounded-full',
                      subject.online ? 'bg-success' : 'bg-muted-foreground/50',
                    )}
                  />
                  <span>{subject.online ? t('online') : t('offline')}</span>
                </p>
              ) : null}
            </div>
          </div>

          {subject.email ? (
            <div className="border-t border-border/60 pt-2.5 text-xs">
              <span className="text-muted-foreground">{t('emailLabel')}: </span>
              <span className="break-all font-medium text-foreground">{subject.email}</span>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {canDm ? (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  setOpen(false);
                  onStartDm?.(subject.id);
                }}
                className="min-h-11 flex-1 text-xs md:min-h-8"
                data-testid={`messenger-profile-dm-${subject.id}`}
              >
                {t('directMessage')}
              </Button>
            ) : null}
            {subject.kind === 'coworker' ? (
              <Link
                to="/$slug/agents"
                params={{ slug }}
                onClick={() => setOpen(false)}
                className={cn(
                  buttonVariants({ variant: 'default', size: 'sm' }),
                  'min-h-11 flex-1 gap-1.5 text-xs md:min-h-8',
                )}
              >
                <ProjectIcon name="externalLink" className="size-3.5" />
                <span>{t('openCoworkerSettings')}</span>
              </Link>
            ) : null}
            {onOpenFullProfile ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setOpen(false);
                  onOpenFullProfile(subject);
                }}
                className={cn(
                  'min-h-11 text-xs md:min-h-8',
                  !canDm && subject.kind !== 'coworker' && 'w-full',
                )}
                data-testid={`messenger-profile-full-${subject.id}`}
              >
                {t('viewFullProfile')}
              </Button>
            ) : null}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
