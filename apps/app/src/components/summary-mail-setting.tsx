// SPDX-License-Identifier: AGPL-3.0-only
// Per-recorder opt-in to automatically email post-meeting AI summaries to active internal org attendees (#13619, Refs #13392 Slice 3).
// Defaults OFF for privacy. Only internal company-domain org attendees receive auto-emails; free-mail and external guests always require human approval.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { SUMMARY_READY_KIND, type SummaryMailSettingState } from '@ludy/kernel-contract';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { ErrorText } from './ui.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { toast } from '../lib/toast.ts';

export function SummaryMailSetting({ muted: mutedProp }: { muted?: boolean }) {
  const t = useTranslations('notifications.summaryMail');
  const queryClient = useQueryClient();
  const hintId = useId();
  const setting = useQuery(orpc.meetings.summaryMail.get.queryOptions({ input: {} }));
  const notifications = useQuery({
    ...orpc.notifications.list.queryOptions({ input: {} }),
    enabled: mutedProp === undefined,
  });
  const muted = mutedProp ?? (notifications.data?.muted?.includes(SUMMARY_READY_KIND) ?? false);

  const set = useMutation({
    mutationFn: async (sendToInternalAttendees: boolean) => {
      if (sendToInternalAttendees && muted) {
        await client.notifications.mute({ kind: SUMMARY_READY_KIND, muted: false });
      }
      return client.meetings.summaryMail.set({ sendToInternalAttendees });
    },
    onSuccess: () => toast(t('saved'), 'success'),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.summaryMail.get.queryOptions({ input: {} }).queryKey });
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.list.key() });
    },
  });

  const state: SummaryMailSettingState | undefined = setting.data;
  const enabled = set.isPending ? set.variables : (state?.sendToInternalAttendees ?? false);
  const busy = setting.isPending || set.isPending;
  const mailOn = getConfig().mailEnabled;

  return (
    <Card className="block space-y-3 p-4" data-testid="summary-mail-setting">
      <div>
        <h2 className="text-sm font-medium text-foreground">{t('title')}</h2>
        <p id={hintId} className="text-xs text-subtle-foreground">
          {t('hint')}
        </p>
      </div>
      <label className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground">
        <Checkbox
          checked={enabled}
          aria-describedby={hintId}
          disabled={busy}
          onCheckedChange={(checked) => set.mutate(checked === true)}
          data-testid="summary-mail-internal-toggle"
        />
        {t('label')}
      </label>
      <p className="text-xs text-muted-foreground">{t('externalNote')}</p>
      {muted && <p className="text-xs text-amber-700 dark:text-amber-400">{t('mutedNote')}</p>}
      {!mailOn && <p className="text-xs text-muted-foreground">{t('mailOff')}</p>}
      {(setting.error || set.error) && <ErrorText>{errorMessage(setting.error ?? set.error)}</ErrorText>}
    </Card>
  );
}
