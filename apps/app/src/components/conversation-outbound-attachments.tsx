// SPDX-License-Identifier: AGPL-3.0-only
// Outbound media attachment picker, preview chips, and channel capability notice for the Inbox reply composer (#13812).
import { useRef } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  conversationOutboundMediaRules,
  type ConversationKind,
  type ConversationOutboundMediaKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Spinner } from '@ludy/ui/components/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../i18n/locale.ts';
import { outboundAcceptAttribute } from '../lib/conversation-outbound-media.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { formatFileSize } from '../lib/format.ts';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { MailPaperclipIcon } from './mail/mail-icons.tsx';

export interface OutboundAttachmentDraft {
  localId: string;
  fileName: string;
  sizeBytes: number;
  mediaKind: ConversationOutboundMediaKind;
  previewUrl: string | null;
  status: 'uploading' | 'ready' | 'error';
  serverId?: string;
  errorText?: string;
}

export function OutboundAttachmentChips({
  items,
  disabled,
  onRemove,
}: {
  items: readonly OutboundAttachmentDraft[];
  disabled?: boolean;
  onRemove: (localId: string) => void;
}) {
  const t = useTranslations('conversations.outboundMedia');
  const locale = useLocale() as Locale;
  if (items.length === 0) return null;

  return (
    <div
      className="flex flex-wrap gap-2 px-3 pt-2"
      aria-label={t('previewListLabel')}
      data-testid="outbound-attachment-chips"
    >
      {items.map((item) => {
        const sizeLabel = formatFileSize(item.sizeBytes, locale);
        return (
          <div
            key={item.localId}
            data-testid={`outbound-attachment-chip-${item.status}`}
            className={cn(
              'flex max-w-full items-center gap-2 rounded-xl border px-2 py-1.5 text-xs',
              item.status === 'error'
                ? 'border-destructive/40 bg-destructive/5 text-destructive'
                : 'border-border bg-muted/40 text-foreground',
            )}
          >
            {item.mediaKind === 'image' && item.previewUrl ? (
              <img
                src={item.previewUrl}
                alt={item.fileName}
                className="size-10 shrink-0 rounded-lg border border-border object-cover"
              />
            ) : (
              <Badge variant="outline" className="shrink-0 font-mono text-xs">
                {item.mediaKind === 'file' ? 'PDF' : item.mediaKind === 'video' ? 'VIDEO' : 'IMG'}
              </Badge>
            )}
            <div className="min-w-0 max-w-44 flex-1">
              <p className="truncate font-medium">{item.fileName}</p>
              <p className="truncate text-xs tabular-nums text-muted-foreground">
                {item.status === 'uploading'
                  ? t('uploading')
                  : item.status === 'error'
                    ? item.errorText ?? t('uploadFailed')
                    : sizeLabel}
              </p>
            </div>
            {item.status === 'uploading' && <Spinner />}
            <button
              type="button"
              disabled={disabled}
              aria-label={t('removeAria', { name: item.fileName })}
              data-testid="outbound-attachment-remove"
              className={cn(
                'inline-flex size-6 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50 max-sm:min-w-11 pointer-coarse:min-w-11',
                TOUCH_BUTTON,
              )}
              onClick={() => onRemove(item.localId)}
            >
              <NavIcon name="close" className="size-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function OutboundAttachButton({
  provider,
  kind,
  disabled,
  onFilesPicked,
}: {
  provider: string;
  kind: ConversationKind;
  disabled: boolean;
  onFilesPicked: (files: File[]) => void;
}) {
  const t = useTranslations('conversations.outboundMedia');
  const inputRef = useRef<HTMLInputElement>(null);
  const rules = conversationOutboundMediaRules(provider, kind);
  const accept = outboundAcceptAttribute(provider, kind);

  const unsupportedReason = !rules.supported
    ? rules.reason === 'comment_thread'
      ? t('unsupportedComment')
      : rules.reason === 'lead'
        ? t('unsupportedLead')
        : t('unsupportedChannel')
    : null;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {rules.supported && (
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={accept}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          data-testid="outbound-attachment-input"
          onChange={(e) => {
            const picked = e.target.files ? Array.from(e.target.files) : [];
            e.target.value = '';
            if (picked.length > 0) onFilesPicked(picked);
          }}
        />
      )}
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={cn('h-7 rounded-lg text-xs', TOUCH_BUTTON)}
              disabled={!rules.supported || disabled}
              aria-label={unsupportedReason ? `${t('attachButton')}: ${unsupportedReason}` : t('attachButton')}
              data-testid="outbound-attachment-button"
              onClick={() => inputRef.current?.click()}
            />
          }
        >
          <MailPaperclipIcon className="size-3.5" />
          <span>{t('attachButton')}</span>
        </TooltipTrigger>
        <TooltipContent>{unsupportedReason ?? t('attachButtonTitle')}</TooltipContent>
      </Tooltip>
      {unsupportedReason && (
        <span
          className="text-xs text-muted-foreground"
          role="note"
          data-testid="outbound-attachment-unsupported"
        >
          {unsupportedReason}
        </span>
      )}
    </div>
  );
}
