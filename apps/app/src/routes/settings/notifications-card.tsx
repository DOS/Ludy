// SPDX-License-Identifier: AGPL-3.0-only
// The member's notification preferences (NT-1, #3592), moved here from the bottom of the bell's screen: which kinds of notice they get, then the daily brief by email. Both are theirs alone
// (a mute is per member and org), so the card is the tab "Thông báo của tôi". The bell's screen keeps the list and a link here. No AI acts on this card: a person switches kinds.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { MORNING_KIND, SUMMARY_READY_KIND, WEEKLY_KIND } from '@ludy/kernel-contract';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoTip } from '../../components/info-tip.tsx';
import { ErrorText } from '../../components/ui.tsx';
import { Anchor } from './frame.tsx';
import { SETTINGS_CARD } from './tabs.ts';
import { meetingsInstalled } from '../../components/linked-meetings.tsx';
import { PushSetting } from '../../components/push-setting.tsx';
import { MorningNoticeSetting } from '../../components/morning-notice-setting.tsx';
import { SummaryMailSetting } from '../../components/summary-mail-setting.tsx';
import { WeeklyNoticeSetting } from '../../components/weekly-notice-setting.tsx';
import { TodayMailSetting } from '../../components/today-mail-setting.tsx';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';
import { kindKey, notificationKinds, type KnownNotificationKind } from '../../lib/notifications.ts';

// The list the bell reads carries the member's mutes, so the card shares its cache entry and a switch here shows in the bell at once.
const refresh = () =>
  void queryClient.invalidateQueries({
    queryKey: orpc.notifications.list.key(),
  });

export function NotificationPreferences() {
  const t = useTranslations('notifications');
  const tNav = useTranslations('nav');
  useModulesVersion(); // the apps of the org can change while this screen is open
  const kinds = notificationKinds(installedModules());
  const list = useQuery(orpc.notifications.list.queryOptions({ input: {} }));
  const muted = list.data?.muted ?? [];
  const mute = useMutation({
    mutationFn: (v: { kind: KnownNotificationKind; muted: boolean }) => client.notifications.mute(v),
    onSettled: refresh,
  });
  return (
    <>
      <Anchor id={SETTINGS_CARD.notifications}>
        <Card className="block space-y-2 p-3.5" data-testid="notification-preferences">
          <div className="flex items-center gap-1.5">
            <h2 className="text-sm font-semibold text-foreground">{t('prefsTitle')}</h2>
            <InfoTip label={t('prefsTitle')}>
              <p>{t('settingsHint')}</p>
            </InfoTip>
          </div>
          <fieldset className="space-y-1" disabled={!list.data}>
            <legend className="mb-1 text-xs font-medium text-muted-foreground">{t('settings')}</legend>
            <div className="grid grid-cols-1 gap-x-3 gap-y-0.5 sm:grid-cols-2 lg:grid-cols-3">
              {kinds.map((kind) => {
                const on = mute.isPending && mute.variables?.kind === kind ? !mute.variables.muted : !muted.includes(kind);
                return (
                  <label key={kind} className="flex min-h-11 items-center gap-2 text-xs text-muted-foreground md:min-h-6">
                    <Checkbox checked={on} disabled={mute.isPending} onCheckedChange={(checked) => mute.mutate({ kind, muted: checked !== true })} />
                    <span className="min-w-0 leading-snug">{t(`kinds.${kindKey(kind)}`)}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>
          {(list.error || mute.error) && <ErrorText>{errorMessage(list.error ?? mute.error)}</ErrorText>}
          {/* Browser push on this device (#3736): one switch for every app's notices, hidden where the deployment has no VAPID keys. */}
          <PushSetting />
        </Card>
      </Anchor>
      {/* The daily "Hôm nay cần bạn" brief by email: the member's own opt-in (#2406). The mail's turn-off link lands on this card with ?todayMail=off. */}
      <Anchor id={SETTINGS_CARD.todayMail}>
        <TodayMailSetting />
      </Anchor>
      {/* The opt-in morning notice of the day's meetings (#3955): kept open above the fold for direct access and meetings-a11y checks. */}
      {meetingsInstalled() && <MorningNoticeSetting muted={muted.includes(MORNING_KIND)} />}
      {/* Secondary meeting email digests folded with keepMounted so the Notifications tab stays comfortably under 1200 px at 1440x900 (#14097). */}
      {meetingsInstalled() && (
        <DisclosureCard
          title={tNav('apps.meetings')}
          defaultOpen={false}
          keepMounted
          data-testid="notification-meetings-emails-section"
        >
          <div className="grid grid-cols-1 gap-4">
            <SummaryMailSetting muted={muted.includes(SUMMARY_READY_KIND)} />
            <WeeklyNoticeSetting muted={muted.includes(WEEKLY_KIND)} />
          </div>
        </DisclosureCard>
      )}
    </>
  );
}
