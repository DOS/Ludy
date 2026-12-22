// SPDX-License-Identifier: AGPL-3.0-only
// Interactive App Card component for Ludy Messenger Pillar 2 (#11757).
// Renders structured app notifications (title, subtitle, status badge, fields, action buttons, footer)
// using React text nodes only (strict XSS safety, zero raw HTML injection) with 44px mobile touch targets.
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import {
  isSafeAppCardUrl,
  type MessengerAppCard as MessengerAppCardData,
  type MessengerAppCardAction,
  type MessengerAppCardStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';

export interface MessengerAppCardProps {
  slug: string;
  messageId: string;
  appName: string | null;
  card: MessengerAppCardData;
  canInteract?: boolean | undefined;
  onReplyPrompt?: ((promptText: string) => void) | undefined;
}

const STATUS_BORDER: Record<MessengerAppCardStatus, string> = {
  info: 'border-l-primary',
  success: 'border-l-emerald-600 dark:border-l-emerald-500',
  warning: 'border-l-amber-500 dark:border-l-amber-400',
  error: 'border-l-destructive',
};

const STATUS_BADGE_VARIANT: Record<MessengerAppCardStatus, 'secondary' | 'outline' | 'destructive'> = {
  info: 'secondary',
  success: 'secondary',
  warning: 'outline',
  error: 'destructive',
};

const ACTION_BUTTON_VARIANT: Record<MessengerAppCardAction['style'], 'default' | 'outline' | 'destructive'> = {
  primary: 'default',
  secondary: 'outline',
  danger: 'destructive',
};

export function MessengerAppCard({
  slug,
  messageId,
  appName,
  card,
  canInteract = true,
  onReplyPrompt,
}: MessengerAppCardProps) {
  const t = useTranslations('messenger.appCard');
  const statusText = card.statusLabel ?? t(`status.${card.status}`);

  return (
    <Card
      className={cn(
        'mt-2 max-w-lg border-border/80 border-l-4 bg-background/90 p-3.5 shadow-xs',
        STATUS_BORDER[card.status],
      )}
      data-testid={`messenger-app-card-${messageId}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {appName ? (
              <Badge variant="outline" className="text-xs">
                {appName}
              </Badge>
            ) : null}
            <Badge
              variant={STATUS_BADGE_VARIANT[card.status]}
              className="text-xs"
              data-testid={`messenger-app-card-status-${messageId}`}
            >
              {statusText}
            </Badge>
          </div>
          <h4 className="break-words text-sm font-semibold text-foreground">{card.title}</h4>
          {card.subtitle ? (
            <p className="break-words text-xs text-muted-foreground">{card.subtitle}</p>
          ) : null}
        </div>
      </div>

      {card.fields.length > 0 ? (
        <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-2 border-t border-border/60 pt-2.5 sm:grid-cols-2">
          {card.fields.map((field, index) => (
            <div key={`${field.label}-${index}`} className="min-w-0">
              <dt className="truncate text-xs font-medium text-muted-foreground">{field.label}</dt>
              <dd className="break-words text-sm text-foreground">{field.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {card.actions.length > 0 ? (
        <div
          className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-2.5"
          role="group"
          aria-label={t('actionsLabel')}
        >
          {card.actions.map((action, index) => {
            const actionKey = action.id ?? `${action.actionType}-${index}`;
            if (action.actionType === 'link') {
              if (!action.url || !isSafeAppCardUrl(action.url)) {
                return null;
              }
              return (
                <a
                  key={actionKey}
                  href={action.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn(
                    'inline-flex min-h-11 items-center justify-center rounded-md border px-3 text-xs font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8',
                    action.style === 'primary'
                      ? 'border-transparent bg-primary text-primary-foreground hover:bg-primary/90'
                      : action.style === 'danger'
                        ? 'border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/20'
                        : 'border-border bg-background text-foreground hover:bg-muted',
                  )}
                  data-testid={`messenger-app-card-action-${messageId}-${actionKey}`}
                >
                  {action.label}
                </a>
              );
            }

            if (action.actionType === 'create_approval_draft') {
              return (
                <Link
                  key={actionKey}
                  to="/$slug/inbox"
                  params={{ slug }}
                  className="inline-flex min-h-11 items-center justify-center rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8"
                  data-testid={`messenger-app-card-action-${messageId}-${actionKey}`}
                >
                  {action.label}
                </Link>
              );
            }

            return (
              <Button
                key={actionKey}
                type="button"
                size="sm"
                variant={ACTION_BUTTON_VARIANT[action.style]}
                disabled={!canInteract || !onReplyPrompt || !action.promptText}
                onClick={() => {
                  if (action.promptText) onReplyPrompt?.(action.promptText);
                }}
                className="min-h-11 md:min-h-8"
                data-testid={`messenger-app-card-action-${messageId}-${actionKey}`}
              >
                {action.label}
              </Button>
            );
          })}
        </div>
      ) : null}

      {card.footer ? (
        <p className="mt-2.5 truncate border-t border-border/40 pt-2 text-xs text-muted-foreground">
          {card.footer}
        </p>
      ) : null}
    </Card>
  );
}
