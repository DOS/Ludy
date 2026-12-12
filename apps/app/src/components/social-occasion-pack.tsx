// SPDX-License-Identifier: AGPL-3.0-only
// The occasion campaign pack's button on the calendar's upcoming occasions (#8177): three weeks before Tết, 8/3, 20/10 and Black Friday a person can set up the pack with one press, no AI needed: the label,
// a mark on the calendar and three draft outlines. When the label already exists the row says so instead. Drafts still go through review and approval like any post.
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { vietnamDayOf } from '@ludy/kernel-contract';
import { PACK_LEAD_DAYS, daysBetween, isPackOccasion, packLabelName, type Occasion } from '@ludy/mod-social/contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { refreshLabels, useLabels } from './social-labels.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

// Whether the pack's button belongs on this occasion today (Vietnam's day, as Home's line counts it): one of the four, three weeks ahead or less, not yet past.
export function packOpenFor(occasion: Pick<Occasion, 'id' | 'date'>, now: Date): boolean {
  if (!isPackOccasion(occasion.id)) return false;
  const away = daysBetween(vietnamDayOf(now), occasion.date);
  return away >= 0 && away <= PACK_LEAD_DAYS;
}

export function OccasionPackButton({ occasion }: { occasion: Pick<Occasion, 'id' | 'date'> }) {
  const t = useTranslations('social.occasions.pack');
  const labels = useLabels();
  const create = useMutation({
    mutationFn: () => client.social.occasionPack.create({ occasion: occasion.id as 'tet', on: occasion.date }),
    onSuccess: () => {
      refreshLabels();
      void queryClient.invalidateQueries({ queryKey: orpc.social.calendarNotes.list.key() });
    },
  });
  if (!isPackOccasion(occasion.id)) return null;
  const name = packLabelName(occasion.id, occasion.date);
  const made = labels.data?.find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (made && made.postCount > 0) return <span className="text-xs text-subtle-foreground">{t('done', { count: made.postCount })}</span>;
  // The label and the mark were made but there is no channel to draft on yet: say so, so pressing again is not a mystery.
  const noChannel = create.data !== undefined && create.data.postIds.length === 0;
  return (
    <span className="flex flex-col items-end gap-1">
      <Button size="sm" variant="outline" disabled={create.isPending || labels.isPending} onClick={() => create.mutate()}>
        {t('create')}
      </Button>
      {noChannel && (
        <span role="status" className="text-xs text-subtle-foreground">
          {t('noChannel')}
        </span>
      )}
      {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
    </span>
  );
}
