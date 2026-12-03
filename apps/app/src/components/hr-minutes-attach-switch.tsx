// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C, O1): per-org settings card for attaching published interview or 1:1
// meeting minutes to an HR record. Off by default and locked until HR_MINUTES_APPROVED_NOTICE_VERSIONS
// records PDPL lawyer sign-off (#5916).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { ErrorText } from './ui.tsx';

export function HrMinutesAttachSwitchCard() {
  const t = useTranslations('meetings.hrMinutesAttachSwitch');
  const query = useQuery(orpc.org.hrMinutesAttach.get.queryOptions({ input: {} }));
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const canEdit = orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin';
  const enabled = query.data?.enabled === true;
  const legalSignOffReady = query.data?.legalSignOffReady === true;

  const flip = useMutation({
    mutationFn: (next: boolean) => orpc.org.hrMinutesAttach.set.call({ enabled: next }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.org.hrMinutesAttach.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesHr.key() });
      toast(t('saved'), 'success');
    },
  });

  if (query.isPending) return null;

  return (
    <Card data-testid="hr-minutes-attach-switch-card">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          {t('title')}
        </CardTitle>
        <CardDescription>{t('hint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={enabled ? 'default' : 'outline'} data-testid="hr-minutes-attach-switch-state">
            {enabled ? t('stateOn') : t('stateOff')}
          </Badge>
          {canEdit ? (
            enabled || legalSignOffReady ? (
              <Button
                size="sm"
                variant="outline"
                className="min-h-11 sm:min-h-0"
                disabled={flip.isPending}
                onClick={() => flip.mutate(!enabled)}
                data-testid="hr-minutes-attach-switch-toggle"
              >
                {enabled ? t('turnOff') : t('turnOn')}
              </Button>
            ) : null
          ) : (
            <p className="text-xs text-muted-foreground">{t('adminOnly')}</p>
          )}
        </div>
        {!legalSignOffReady && !enabled && (
          <p className="text-xs text-muted-foreground" data-testid="hr-minutes-attach-legal-pending">
            {t('legalPending')}
          </p>
        )}
        {flip.error ? <ErrorText>{errorMessage(flip.error)}</ErrorText> : null}
      </CardContent>
    </Card>
  );
}
