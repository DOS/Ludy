// SPDX-License-Identifier: AGPL-3.0-only
// Website live chat widget settings card (web_chat, #12307, Wave E5).
// Embedded in both Inbox Settings drawer and Social Channels settings so a one-person business can enable
// live chat with zero setup (defaults pre-filled) and paste one <script> tag on external sites.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  WEB_CHAT_ACCENTS,
  WEB_CHAT_ALLOWED_ORIGINS_MAX,
  WEB_CHAT_LOCALES,
  type WebChatAccent,
  type WebChatLocale,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { handleInlineEscape, useInlineDisclosureFocus } from '../lib/conversation-focus.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { toast } from '../lib/toast.ts';
import { ErrorText, Spinner } from './ui.tsx';

type WidgetData = Awaited<ReturnType<typeof client.conversations.webChatWidget>>;

interface WidgetDraft {
  enabled: boolean;
  title: string;
  greeting: string;
  offlineMessage: string;
  accent: WebChatAccent;
  locale: WebChatLocale;
  requireContactInfo: boolean;
  showOnBioPage: boolean;
  showOnLandingPages: boolean;
  allowedOriginsText: string;
}

const ACCENT_SWATCH_CLASS: Record<WebChatAccent, string> = {
  blue: 'bg-label-blue text-primary-foreground',
  emerald: 'bg-label-green text-primary-foreground',
  amber: 'bg-label-orange text-primary-foreground',
  rose: 'bg-label-red text-primary-foreground',
  slate: 'bg-foreground text-background',
};

function draftFromWidget(data: WidgetData): WidgetDraft {
  return {
    enabled: data.enabled,
    title: data.title,
    greeting: data.greeting,
    offlineMessage: data.offlineMessage,
    accent: data.accent,
    locale: data.locale,
    requireContactInfo: data.requireContactInfo,
    showOnBioPage: data.showOnBioPage,
    showOnLandingPages: data.showOnLandingPages,
    allowedOriginsText: Array.isArray(data.allowedOrigins) ? data.allowedOrigins.join('\n') : '',
  };
}

function buildEmbedSnippet(embedOrigin: string, widgetKey: string): string {
  const base = embedOrigin.replace(/\/+$/, '');
  const src = base ? `${base}/api/web-chat/widget.js` : '/api/web-chat/widget.js';
  return `<script src="${src}" data-widget="${widgetKey}" defer></script>`;
}

function WidgetEditor({
  data,
  canEdit,
  embedded,
}: {
  data: WidgetData;
  canEdit: boolean;
  embedded: boolean;
}) {
  const t = useTranslations('social.webChat');
  const tc = useTranslations('common');
  const [draft, setDraft] = useState<WidgetDraft>(() => draftFromWidget(data));
  const [confirmRotate, setConfirmRotate] = useState(false);
  const rotateTriggerRef = useRef<HTMLButtonElement>(null);
  const cancelRotateRef = useRef<HTMLButtonElement>(null);
  const rotateDescId = useId();
  const idPrefix = useId();

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.conversations.webChatWidget.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.channels.key() });
  };

  const save = useMutation({
    mutationFn: () => {
      const allowedOrigins = draft.allowedOriginsText
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      return client.conversations.saveWebChatWidget({
        enabled: draft.enabled,
        title: draft.title.trim() || data.title,
        greeting: draft.greeting.trim() || data.greeting,
        offlineMessage: draft.offlineMessage.trim() || data.offlineMessage,
        accent: draft.accent,
        locale: draft.locale,
        requireContactInfo: draft.requireContactInfo,
        showOnBioPage: draft.showOnBioPage,
        showOnLandingPages: draft.showOnLandingPages,
        allowedOrigins,
      });
    },
    onSuccess: (next) => {
      setDraft(draftFromWidget(next));
      toast(t('saved'));
      invalidate();
    },
  });

  const rotate = useMutation({
    mutationFn: () => client.conversations.rotateWebChatWidgetKey({}),
    onSuccess: (next) => {
      setConfirmRotate(false);
      setDraft(draftFromWidget(next));
      toast(t('rotated'));
      invalidate();
    },
  });

  useInlineDisclosureFocus({
    open: confirmRotate,
    openTargetRef: cancelRotateRef,
    returnTargetRef: rotateTriggerRef,
    recoverFocusWhen: Boolean(rotate.error) && !rotate.isPending,
  });

  const disabled = !canEdit || save.isPending || rotate.isPending;
  const fallbackOrigin =
    data.embedOrigin || (typeof window !== 'undefined' ? window.location.origin : '');
  const embedSnippet = data.widgetKey ? buildEmbedSnippet(fallbackOrigin, data.widgetKey) : null;
  const originCount = draft.allowedOriginsText
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean).length;

  const content = (
    <div className="space-y-4" data-testid="web-chat-widget-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          {embedded ? (
            <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
          ) : (
            <h2 className="text-sm font-medium text-foreground">{t('title')}</h2>
          )}
          <p className="text-xs text-subtle-foreground">{t('hint')}</p>
        </div>
        <Badge variant={draft.enabled ? 'success' : 'secondary'}>
          {t(draft.enabled ? 'statusOn' : 'statusOff')}
        </Badge>
      </div>

      <label className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border px-3 py-2 text-sm font-medium text-foreground">
        <Checkbox
          checked={draft.enabled}
          disabled={disabled}
          data-testid="web-chat-enabled-checkbox"
          onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, enabled: checked === true }))}
        />
        <span>{t('enableLabel')}</span>
      </label>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-title`}>{t('fieldTitle')}</Label>
          <Input
            id={`${idPrefix}-title`}
            value={draft.title}
            maxLength={80}
            disabled={disabled}
            onChange={(e) => setDraft((prev) => ({ ...prev, title: e.target.value }))}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-locale`}>{t('fieldLocale')}</Label>
          <NativeSelect
            id={`${idPrefix}-locale`}
            className="w-full"
            value={draft.locale}
            disabled={disabled}
            onChange={(e) => setDraft((prev) => ({ ...prev, locale: e.target.value as WebChatLocale }))}
          >
            {WEB_CHAT_LOCALES.map((loc) => (
              <NativeSelectOption key={loc} value={loc}>
                {t(`locale.${loc}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-greeting`}>{t('fieldGreeting')}</Label>
        <Textarea
          id={`${idPrefix}-greeting`}
          rows={2}
          maxLength={300}
          disabled={disabled}
          value={draft.greeting}
          onChange={(e) => setDraft((prev) => ({ ...prev, greeting: e.target.value }))}
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-offline`}>{t('fieldOffline')}</Label>
        <Textarea
          id={`${idPrefix}-offline`}
          rows={2}
          maxLength={300}
          disabled={disabled}
          value={draft.offlineMessage}
          onChange={(e) => setDraft((prev) => ({ ...prev, offlineMessage: e.target.value }))}
        />
      </div>

      <div className="space-y-1.5">
        <span className="block text-sm font-medium text-foreground">{t('fieldAccent')}</span>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('fieldAccent')}>
          {WEB_CHAT_ACCENTS.map((accent) => {
            const active = draft.accent === accent;
            return (
              <button
                key={accent}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                onClick={() => setDraft((prev) => ({ ...prev, accent }))}
                className={cn(
                  'inline-flex min-h-11 items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active ? 'border-foreground bg-muted text-foreground' : 'border-border bg-background text-muted-foreground hover:text-foreground',
                )}
              >
                <span className={cn('size-3 rounded-full', ACCENT_SWATCH_CLASS[accent])} aria-hidden="true" />
                <span>{t(`accent.${accent}`)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="space-y-1.5 rounded-lg border border-border p-3">
        <label className="flex min-h-11 items-start gap-2.5 text-sm text-foreground">
          <Checkbox
            className="mt-1"
            checked={draft.showOnBioPage}
            disabled={disabled}
            onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, showOnBioPage: checked === true }))}
          />
          <span>
            {t('showOnBioPage')}
            <span className="block text-xs text-subtle-foreground">{t('showOnBioPageHint')}</span>
          </span>
        </label>
        <label className="flex min-h-11 items-start gap-2.5 text-sm text-foreground">
          <Checkbox
            className="mt-1"
            checked={draft.showOnLandingPages}
            disabled={disabled}
            onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, showOnLandingPages: checked === true }))}
          />
          <span>
            {t('showOnLandingPages')}
            <span className="block text-xs text-subtle-foreground">{t('showOnLandingPagesHint')}</span>
          </span>
        </label>
        <label className="flex min-h-11 items-start gap-2.5 text-sm text-foreground">
          <Checkbox
            className="mt-1"
            checked={draft.requireContactInfo}
            disabled={disabled}
            onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, requireContactInfo: checked === true }))}
          />
          <span>
            {t('requireContactInfo')}
            <span className="block text-xs text-subtle-foreground">{t('requireContactInfoHint')}</span>
          </span>
        </label>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-origins`}>{t('fieldAllowedOrigins')}</Label>
        <Textarea
          id={`${idPrefix}-origins`}
          rows={3}
          disabled={disabled}
          placeholder="https://shop.example.com"
          value={draft.allowedOriginsText}
          onChange={(e) => setDraft((prev) => ({ ...prev, allowedOriginsText: e.target.value }))}
          className="font-mono text-xs"
        />
        <p className="text-xs text-subtle-foreground">
          {t('allowedOriginsHint', { count: String(originCount), max: String(WEB_CHAT_ALLOWED_ORIGINS_MAX) })}
        </p>
      </div>

      <div className="rounded-xl border border-border bg-muted/30 p-3" aria-label={t('previewLabel')} data-testid="web-chat-preview">
        <p className="mb-2 text-xs font-medium text-muted-foreground">{t('previewLabel')}</p>
        <div className="overflow-hidden rounded-xl border border-border bg-background shadow-xs">
          <div className={cn('px-3 py-2 text-xs font-semibold', ACCENT_SWATCH_CLASS[draft.accent])}>
            {draft.title.trim() || data.title}
          </div>
          <div className="space-y-2 p-3">
            <p className="max-w-[85%] rounded-lg bg-muted px-2.5 py-2 text-xs text-foreground">
              {draft.greeting.trim() || data.greeting}
            </p>
            <div className="flex items-center justify-between rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground">
              <span>{t('previewInput')}</span>
              <span className={cn('rounded px-2 py-0.5 text-xs font-medium', ACCENT_SWATCH_CLASS[draft.accent])}>
                {t('previewSend')}
              </span>
            </div>
          </div>
        </div>
      </div>

      {embedSnippet && (
        <div className="space-y-2 border-t border-border pt-3">
          <CopyField
            value={embedSnippet}
            label={t('embedSnippetLabel')}
            copyLabel={t('copy')}
            copiedLabel={t('copied')}
            buttonClassName="max-md:min-h-11"
          />
          <p className="text-xs text-subtle-foreground">{t('embedSnippetHint')}</p>
          {canEdit && !confirmRotate && (
            <Button
              ref={rotateTriggerRef}
              type="button"
              variant="ghost"
              size="sm"
              className={TOUCH_BUTTON}
              disabled={disabled}
              data-testid="web-chat-rotate-key"
              onClick={() => {
                rotate.reset();
                setConfirmRotate(true);
              }}
            >
              {t('rotateKey')}
            </Button>
          )}
          {confirmRotate && (
            <div
              className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm"
              role="alertdialog"
              aria-label={t('rotateTitle')}
              aria-describedby={rotateDescId}
              data-testid="web-chat-rotate-confirm-dialog"
              onKeyDown={(e) =>
                handleInlineEscape(
                  e,
                  () => {
                    rotate.reset();
                    setConfirmRotate(false);
                  },
                  rotate.isPending,
                )
              }
            >
              <p className="font-medium text-foreground">{t('rotateTitle')}</p>
              <p id={rotateDescId} className="text-muted-foreground">
                {t('rotateBody')}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className={TOUCH_BUTTON}
                  loading={rotate.isPending}
                  data-testid="web-chat-rotate-confirm"
                  onClick={() => rotate.mutate()}
                >
                  {t('rotateConfirm')}
                </Button>
                <Button
                  ref={cancelRotateRef}
                  type="button"
                  variant="outline"
                  size="sm"
                  className={TOUCH_BUTTON}
                  disabled={rotate.isPending}
                  onClick={() => {
                    rotate.reset();
                    setConfirmRotate(false);
                  }}
                >
                  {tc('cancel')}
                </Button>
              </div>
              {rotate.error && <ErrorText>{errorMessage(rotate.error)}</ErrorText>}
            </div>
          )}
        </div>
      )}

      {(save.error || (!confirmRotate && rotate.error)) && (
        <ErrorText>{errorMessage(save.error ?? rotate.error)}</ErrorText>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        {canEdit ? (
          <Button
            type="button"
            className="max-md:min-h-11"
            loading={save.isPending}
            disabled={disabled || originCount > WEB_CHAT_ALLOWED_ORIGINS_MAX}
            data-testid="web-chat-save"
            onClick={() => save.mutate()}
          >
            {t('save')}
          </Button>
        ) : (
          <p className="text-xs text-subtle-foreground">{t('adminsOnly')}</p>
        )}
      </div>
    </div>
  );

  return embedded ? content : <Card className="block p-4">{content}</Card>;
}

export function WebChatWidgetCard({
  canEdit,
  embedded = false,
}: {
  canEdit: boolean;
  embedded?: boolean | undefined;
}) {
  const widget = useQuery(orpc.conversations.webChatWidget.queryOptions({ input: {} }));
  if (widget.isLoading) return <Spinner />;
  if (widget.error) return <ErrorText>{errorMessage(widget.error)}</ErrorText>;
  if (!widget.data || Array.isArray(widget.data)) return null;
  return (
    <WidgetEditor
      key={`${widget.data.widgetKey ?? 'new'}-${widget.data.updatedAt ?? 'default'}`}
      data={widget.data}
      canEdit={canEdit}
      embedded={embedded}
    />
  );
}
