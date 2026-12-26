// SPDX-License-Identifier: AGPL-3.0-only
// Message composer with @Vy inline mention trigger for Ludy Messenger (#9639, Refs #9274).
// Strictly enforces DESIGN.md 1.1: Vy is the ONLY conversational AI in Messenger.
// Wired to real org permissions (useOrgPermissions) and AI budget meter (useAiAvailability).
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Textarea } from '@ludy/ui/components/textarea';
import type { AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import {
  detectVyMentionClient,
  insertVyMention,
  resolveMessengerVyStatus,
} from '../../lib/messenger.ts';

export interface MessengerComposerProps {
  channelName: string;
  isDm?: boolean;
  placeholderOverride?: string;
  gmName: string;
  canUseVy: boolean;
  permissionsLoaded: boolean;
  aiStatus: AiAvailabilityStatus;
  disabled?: boolean;
  sending?: boolean;
  onSend: (body: string) => void | Promise<unknown>;
  prefillDraft?: { text: string; seq: number } | null;
  testIdPrefix?: string;
}

export function MessengerComposer({
  channelName,
  isDm = false,
  placeholderOverride,
  gmName,
  canUseVy,
  permissionsLoaded,
  aiStatus,
  disabled = false,
  sending = false,
  onSend,
  prefillDraft = null,
  testIdPrefix = 'messenger-composer',
}: MessengerComposerProps) {
  const t = useTranslations('messenger.composer');
  const [draft, setDraft] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!prefillDraft) return;
    setDraft((prev) => (prev.trim().length > 0 ? `${prev.trimEnd()}\n${prefillDraft.text}` : prefillDraft.text));
    textareaRef.current?.focus();
  }, [prefillDraft]);

  const vyStatus = resolveMessengerVyStatus({ canUseVy, permissionsLoaded, aiStatus });
  const vyEnabled = vyStatus === 'ready';
  const mentionsVy = detectVyMentionClient(draft);

  const placeholder =
    placeholderOverride ??
    (isDm
      ? t('dmPlaceholder', { channel: channelName, name: gmName })
      : t('placeholder', { channel: channelName, name: gmName }));

  const submit = () => {
    const trimmed = draft.trim();
    if (!trimmed || disabled || sending) return;
    setDraft('');
    Promise.resolve(onSend(trimmed)).catch(() => {
      // Restore draft when optimistic send fails so the user does not lose typed text.
      setDraft((prev) => (prev.trim().length === 0 ? trimmed : prev));
    });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  const handleInsertVy = () => {
    if (!vyEnabled || disabled) return;
    setDraft((prev) => insertVyMention(prev, gmName));
    textareaRef.current?.focus();
  };

  const statusHint =
    vyStatus === 'aiOff'
      ? t('vyOffHint')
      : vyStatus === 'budgetStop'
        ? t('vyBudgetStopHint')
        : vyStatus === 'noPermission'
          ? t('vyNoPermissionHint', { name: gmName })
          : mentionsVy
            ? t('vyActiveHint', { name: gmName })
            : null;

  return (
    <form
      onSubmit={handleSubmit}
      className="border-t border-border/70 bg-background p-3"
      data-testid={testIdPrefix}
    >
      <div className="space-y-2">
        <Textarea
          ref={textareaRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          aria-label={placeholder}
          disabled={disabled}
          rows={2}
          maxLength={10_000}
          className="min-h-11 resize-none text-sm"
          data-testid={`${testIdPrefix}-input`}
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={mentionsVy && vyEnabled ? 'secondary' : 'outline'}
              disabled={!vyEnabled || disabled}
              onClick={handleInsertVy}
              aria-label={t('mentionVyLabel', { name: gmName })}
              className="min-h-11 px-3 text-xs motion-reduce:transition-none md:min-h-8"
              data-testid={`${testIdPrefix}-vy-btn`}
            >
              {t('mentionVy', { name: gmName })}
            </Button>

            {statusHint ? (
              <span
                className="text-xs text-muted-foreground"
                data-testid={`${testIdPrefix}-vy-status`}
              >
                {mentionsVy && vyEnabled ? (
                  <Badge variant="secondary" className="text-xs font-normal">
                    {statusHint}
                  </Badge>
                ) : (
                  statusHint
                )}
              </span>
            ) : null}
          </div>

          <Button
            type="submit"
            size="sm"
            loading={sending}
            disabled={!draft.trim() || disabled || sending}
            className="min-h-11 px-4 motion-reduce:transition-none md:min-h-8"
            data-testid={`${testIdPrefix}-send`}
          >
            {t('send')}
          </Button>
        </div>
      </div>
    </form>
  );
}
