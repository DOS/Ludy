// SPDX-License-Identifier: AGPL-3.0-only
// Personal to-do .ics / webcal:// subscription feed modal (#6752, ADR-0067 D-3):
// Allows a member to generate, copy (https:// for Google Calendar, 1-click webcal:// for Apple Calendar),
// toggle privacy-by-default title disclosure (includeTitles), rotate, or revoke their personal feed link.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { serverOrigin } from '../lib/api-base.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';

export const todoFeedHttpsUrl = (origin: string, token: string) => `${origin.replace(/\/+$/, '')}/cal/${token}.ics`;
export const todoFeedWebcalUrl = (httpsUrl: string) => httpsUrl.replace(/^https?:\/\//i, 'webcal://');

export function TodoFeedDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('myWork.feed');
  const common = useTranslations('common');
  const f = useFormat();
  const titleToggleId = useId();
  const [madeToken, setMadeToken] = useState<string | null>(null);
  const [copiedMode, setCopiedMode] = useState<'https' | 'webcal' | null>(null);
  const [draftIncludeTitles, setDraftIncludeTitles] = useState(false);

  const feedQuery = useQuery({
    ...orpc.notes.todos.feed.get.queryOptions({ input: {} }),
    enabled: open,
  });

  const live = feedQuery.data ?? null;

  useEffect(() => {
    if (!open) {
      setMadeToken(null);
      setCopiedMode(null);
      setDraftIncludeTitles(false);
    }
  }, [open]);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.notes.todos.feed.get.key() });

  const createMutation = useMutation({
    mutationFn: (includeTitles: boolean) => client.notes.todos.feed.create({ includeTitles }),
    onSuccess: (res) => {
      setMadeToken(res.token);
      setCopiedMode(null);
      setDraftIncludeTitles(res.includeTitles);
      refresh();
      toast(t('createdToast'), 'success');
    },
  });

  const toggleTitlesMutation = useMutation({
    mutationFn: (includeTitles: boolean) => client.notes.todos.feed.setIncludeTitles({ includeTitles }),
    onSuccess: (res) => {
      refresh();
      toast(res.includeTitles ? t('titlesEnabledToast') : t('titlesMaskedToast'), 'success');
    },
  });

  const revokeMutation = useMutation({
    mutationFn: () => client.notes.todos.feed.revoke({}),
    onSuccess: () => {
      setMadeToken(null);
      setCopiedMode(null);
      setDraftIncludeTitles(false);
      refresh();
      toast(t('revokedToast'), 'success');
    },
  });

  const httpsUrl = madeToken ? todoFeedHttpsUrl(serverOrigin(), madeToken) : null;
  const webcalUrl = httpsUrl ? todoFeedWebcalUrl(httpsUrl) : null;
  const includeTitles = toggleTitlesMutation.isPending
    ? toggleTitlesMutation.variables
    : live
      ? live.includeTitles
      : draftIncludeTitles;
  const busy = createMutation.isPending || toggleTitlesMutation.isPending || revokeMutation.isPending;

  const copyUrl = async (value: string, mode: 'https' | 'webcal') => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        setCopiedMode(mode);
        return;
      }
      if (typeof document !== 'undefined') {
        const area = document.createElement('textarea');
        area.value = value;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.left = '-9999px';
        area.style.top = '0';
        document.body.appendChild(area);
        area.focus();
        area.select();
        const copied = document.execCommand('copy');
        document.body.removeChild(area);
        setCopiedMode(copied ? mode : null);
        return;
      }
      setCopiedMode(null);
    } catch {
      setCopiedMode(null);
    }
  };

  const handleToggleIncludeTitles = (next: boolean) => {
    if (live) {
      toggleTitlesMutation.mutate(next);
    } else {
      setDraftIncludeTitles(next);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" closeLabel={common('close')} data-testid="todo-feed-dialog">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {feedQuery.error ? (
            <ErrorText>{errorMessage(feedQuery.error)}</ErrorText>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2">
              <p className="text-xs text-muted-foreground" data-testid="todo-feed-status">
                {feedQuery.isPending
                  ? common('loading')
                  : live
                    ? t('liveStatus', { at: f.dateTime(live.createdAt) })
                    : t('noneStatus')}
              </p>
              <Badge variant={live ? 'brand' : 'outline'} data-testid="todo-feed-privacy-badge">
                {includeTitles ? t('titlesBadgeVisible') : t('titlesBadgeMasked')}
              </Badge>
            </div>
          )}

          <div className="space-y-2 rounded-md border border-border p-3" data-testid="todo-feed-privacy-box">
            <div className="flex items-start gap-2.5">
              <Checkbox
                id={titleToggleId}
                data-testid="todo-feed-include-titles-checkbox"
                checked={includeTitles}
                disabled={busy || feedQuery.isPending}
                onCheckedChange={(checked) => handleToggleIncludeTitles(checked === true)}
                className="mt-0.5 max-md:size-5"
              />
              <div className="space-y-1">
                <Label htmlFor={titleToggleId} className="cursor-pointer text-sm font-medium text-foreground max-md:min-h-11">
                  {t('includeTitlesLabel')}
                </Label>
                <p className="text-xs text-subtle-foreground">{t('includeTitlesDisclosure')}</p>
              </div>
            </div>
            {!includeTitles && (
              <Alert className="py-2">
                <AlertDescription className="text-xs">{t('maskedPreview')}</AlertDescription>
              </Alert>
            )}
          </div>

          {createMutation.error && <ErrorText>{errorMessage(createMutation.error)}</ErrorText>}
          {toggleTitlesMutation.error && <ErrorText>{errorMessage(toggleTitlesMutation.error)}</ErrorText>}
          {revokeMutation.error && <ErrorText>{errorMessage(revokeMutation.error)}</ErrorText>}

          {httpsUrl && webcalUrl && (
            <div className="space-y-3 rounded-lg border border-primary/40 bg-primary/5 p-3" data-testid="todo-feed-links">
              <p className="text-xs font-medium text-foreground">{t('onceHint')}</p>

              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">{t('appleTitle')}</span>
                  <a
                    href={webcalUrl}
                    data-testid="todo-feed-webcal-open"
                    className="inline-flex items-center justify-center rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
                  >
                    {t('appleOpenAction')}
                  </a>
                </div>
                <div className="flex gap-2">
                  <Input
                    readOnly
                    value={webcalUrl}
                    aria-label={t('appleUrlLabel')}
                    data-testid="todo-feed-webcal-input"
                    onFocus={(e) => e.target.select()}
                    className="h-9 text-xs sm:h-8"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="todo-feed-copy-webcal"
                    onClick={() => void copyUrl(webcalUrl, 'webcal')}
                    className="max-md:min-h-11"
                  >
                    {copiedMode === 'webcal' ? t('copied') : t('copy')}
                  </Button>
                </div>
                <p className="text-xs text-subtle-foreground">{t('appleHint')}</p>
              </div>

              <div className="space-y-1.5 border-t border-border pt-2.5">
                <span className="block text-xs font-medium text-foreground">{t('googleTitle')}</span>
                <div className="flex gap-2">
                  <Input
                    readOnly
                    value={httpsUrl}
                    aria-label={t('googleUrlLabel')}
                    data-testid="todo-feed-https-input"
                    onFocus={(e) => e.target.select()}
                    className="h-9 text-xs sm:h-8"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="todo-feed-copy-https"
                    onClick={() => void copyUrl(httpsUrl, 'https')}
                    className="max-md:min-h-11"
                  >
                    {copiedMode === 'https' ? t('copied') : t('copy')}
                  </Button>
                </div>
                <p className="text-xs text-subtle-foreground">{t('googleHint')}</p>
              </div>
            </div>
          )}

          {feedQuery.isSuccess && (
            <div className="flex flex-wrap items-center gap-2">
              {live ? (
                <ConfirmDialog
                  render={
                    <Button type="button" size="sm" variant="outline" data-testid="todo-feed-rotate-btn" className="max-md:min-h-11" />
                  }
                  disabled={busy}
                  title={t('rotateTitle')}
                  description={t('rotateDescription')}
                  confirm={t('rotateConfirm')}
                  destructive
                  onConfirm={() => createMutation.mutate(live.includeTitles)}
                >
                  {t('rotate')}
                </ConfirmDialog>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  data-testid="todo-feed-create-btn"
                  onClick={() => createMutation.mutate(draftIncludeTitles)}
                  className="max-md:min-h-11"
                >
                  {t('create')}
                </Button>
              )}

              {live && (
                <ConfirmDialog
                  render={
                    <Button type="button" size="sm" variant="ghost" data-testid="todo-feed-revoke-btn" className="max-md:min-h-11" />
                  }
                  disabled={busy}
                  title={t('revokeTitle')}
                  description={t('revokeDescription')}
                  confirm={t('revokeConfirm')}
                  destructive
                  onConfirm={() => revokeMutation.mutate()}
                >
                  {t('revoke')}
                </ConfirmDialog>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" className="max-md:min-h-11" />}>{common('close')}</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
