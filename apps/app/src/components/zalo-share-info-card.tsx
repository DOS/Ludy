// SPDX-License-Identifier: AGPL-3.0-only
// Settings card for the fixed Zalo OA share-info card copy (#8183, owner decision 2026-12-12):
// Owners and admins configure the fixed title and subtitle (purpose text shown to the customer and recorded
// in the Decree 13 consent log). Never AI-generated; defaults work out of the box with zero setup.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  ZALO_SHARE_INFO_DEFAULT_SUBTITLE,
  ZALO_SHARE_INFO_DEFAULT_TITLE,
  ZALO_SHARE_INFO_SUBTITLE_MAX,
  ZALO_SHARE_INFO_TITLE_MAX,
  type ZaloShareInfoSetting,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';

export function ZaloShareInfoCard() {
  const t = useTranslations('conversations');
  const key = orpc.conversations.zaloShareInfoSetting.queryKey({ input: {} });
  const current = useQuery(orpc.conversations.zaloShareInfoSetting.queryOptions({ input: {} }));

  const [title, setTitle] = useState(ZALO_SHARE_INFO_DEFAULT_TITLE);
  const [subtitle, setSubtitle] = useState(ZALO_SHARE_INFO_DEFAULT_SUBTITLE);
  const [dirty, setDirty] = useState(false);

  const syncFromServer = (data: ZaloShareInfoSetting) => {
    setTitle(data.title);
    setSubtitle(data.subtitle);
    setDirty(false);
  };

  useEffect(() => {
    if (current.data && !dirty) syncFromServer(current.data);
  }, [current.data, dirty]);

  const save = useMutation({
    scope: { id: 'zalo-share-info-setting' },
    mutationFn: (payload: { title: string | null; subtitle: string | null }) =>
      client.conversations.setZaloShareInfoSetting(payload),
    onSuccess: (saved) => {
      queryClient.setQueryData(key, saved);
      syncFromServer(saved);
    },
  });

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    const cleanSubtitle = subtitle.trim();
    if (!cleanTitle || !cleanSubtitle) return;
    save.mutate({
      title: cleanTitle === ZALO_SHARE_INFO_DEFAULT_TITLE ? null : cleanTitle,
      subtitle: cleanSubtitle === ZALO_SHARE_INFO_DEFAULT_SUBTITLE ? null : cleanSubtitle,
    });
  };

  const handleReset = () => {
    save.mutate({ title: null, subtitle: null });
  };

  const canSave = title.trim().length > 0 && subtitle.trim().length > 0 && dirty;

  return (
    <Card padding="md" className="block space-y-3" data-testid="zalo-share-info-settings-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium text-muted-foreground">{t('shareInfo.settingsTitle')}</h2>
        {current.data?.isDefault && <Badge variant="outline">{t('shareInfo.defaultBadge')}</Badge>}
      </div>
      <p className="text-xs text-muted-foreground">{t('shareInfo.settingsHint')}</p>
      {current.isLoading ? (
        <p className="text-sm text-muted-foreground">{t('shareInfo.loading')}</p>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="zalo-share-info-title">{t('shareInfo.titleLabel')}</Label>
            <Input
              id="zalo-share-info-title"
              value={title}
              maxLength={ZALO_SHARE_INFO_TITLE_MAX}
              onChange={(e) => {
                setTitle(e.target.value);
                setDirty(true);
              }}
              data-testid="zalo-share-info-title-input"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="zalo-share-info-subtitle">{t('shareInfo.subtitleLabel')}</Label>
            <Textarea
              id="zalo-share-info-subtitle"
              aria-describedby="zalo-share-info-subtitle-hint"
              rows={2}
              value={subtitle}
              maxLength={ZALO_SHARE_INFO_SUBTITLE_MAX}
              onChange={(e) => {
                setSubtitle(e.target.value);
                setDirty(true);
              }}
              data-testid="zalo-share-info-subtitle-input"
            />
            <p id="zalo-share-info-subtitle-hint" className="text-xs text-muted-foreground">
              {t('shareInfo.subtitleHint')}
            </p>
          </div>
          {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              className={TOUCH_BUTTON}
              loading={save.isPending}
              disabled={!canSave}
              data-testid="zalo-share-info-save"
            >
              {t('shareInfo.save')}
            </Button>
            {!current.data?.isDefault && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={TOUCH_BUTTON}
                disabled={save.isPending}
                onClick={handleReset}
                data-testid="zalo-share-info-reset"
              >
                {t('shareInfo.reset')}
              </Button>
            )}
          </div>
        </form>
      )}
    </Card>
  );
}
