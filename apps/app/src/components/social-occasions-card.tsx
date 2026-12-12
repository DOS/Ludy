// SPDX-License-Identifier: AGPL-3.0-only
// Per-org switches to turn a campaign pack occasion wake off (#8318, follow-up of #8177):
// default ON for all four pack occasions (Tết, 8/3, 20/10, Black Friday); owners and admins toggle,
// members and viewers see the current state read-only.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { SOCIAL_PACK_OCCASIONS, type SocialPackOccasion } from '@ludy/kernel-contract';
import { Switch } from '@ludy/ui/components/switch';
import { ErrorText, Spinner } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

export function OccasionsCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('social.occasions');
  const current = useQuery(orpc.social.occasions.off.queryOptions({ input: {} }));
  const set = useMutation({
    mutationFn: (vars: { occasion: SocialPackOccasion; enabled: boolean }) => client.social.occasions.set(vars),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.social.occasions.off.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.today.list.queryKey() });
    },
  });

  if (current.isLoading) return <Spinner />;

  const offSet = new Set<SocialPackOccasion>(current.data?.off ?? []);
  const readFailed = Boolean(current.error && !current.data);

  return (
    <div className="space-y-2.5" data-testid="social-occasions-card">
      {current.error && <ErrorText>{errorMessage(current.error)}</ErrorText>}
      {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
      <ul className="divide-y divide-border rounded-lg border border-border">
        {SOCIAL_PACK_OCCASIONS.map((id) => {
          const name = t(`names.${id}`);
          const pendingThis = set.isPending && set.variables?.occasion === id;
          const checked = pendingThis && set.variables ? set.variables.enabled : !offSet.has(id);
          return (
            <li key={id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm" data-testid={`social-occasion-row-${id}`}>
              <span className="min-w-0 text-foreground">{name}</span>
              <Switch
                checked={checked}
                disabled={!canEdit || readFailed || (set.isPending && !pendingThis)}
                aria-label={t('settings.switchLabel', { name })}
                aria-busy={pendingThis ? true : undefined}
                onCheckedChange={(enabled) => {
                  if (set.isPending) return;
                  set.mutate({ occasion: id, enabled });
                }}
              />
            </li>
          );
        })}
      </ul>
      {!canEdit && <p className="text-xs text-subtle-foreground">{t('settings.adminsOnly')}</p>}
    </div>
  );
}
