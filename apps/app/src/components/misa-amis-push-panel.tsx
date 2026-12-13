// SPDX-License-Identifier: AGPL-3.0-only
// Sending to MISA AMIS Kế toán from the connection card (#3902, S3b-2b of #3854). Two parts. The confirm block under a preview with nothing blocked: an owner or admin confirms the batch they saw (bound to its
// digest; if the data changed since, the server queues nothing), after a second click that says plainly the send cannot be taken back. The list of what was sent, with the state MISA gave each request, MISA's
// own reason for a refusal (untrusted: shown as text, never as markup) and, for a request MISA never answered for, the two answers a person can give after looking in AMIS. Nothing is sent without the person.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { MisaAmisPreview, MisaAmisPushConfirm, MisaAmisPushConfirmed, MisaAmisPushRow } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { canSettle, checkIsYoung, confirmedAnything, openRows, previewSendable, type PushOffer } from '../lib/misa-amis-push.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText } from './ui.tsx';

// How often the list is read again while a request is open.
const PUSH_REFRESH_MS = 15_000;

const refresh = async () => {
  await queryClient.invalidateQueries({ queryKey: orpc.misaAmis.pushes.list.key() });
};

/** Under a preview: the offer to send what the person just looked at. `ask` is the preview's own ask, which the server runs again and compares by digest. */
export function MisaAmisPushConfirm({ result, ask, connectionId, offer }: { result: MisaAmisPreview; ask: Omit<MisaAmisPushConfirm, 'connectionId' | 'digest'>; connectionId: string; offer: PushOffer }) {
  const t = useTranslations('misaAmisPush');
  const send = useMutation<MisaAmisPushConfirmed>({
    mutationFn: () => client.vouchers.misaAmisPush({ ...ask, connectionId, digest: result.digest }),
    onSuccess: refresh,
  });
  if (offer === 'hidden' || !previewSendable(result)) return null;
  if (offer === 'needs_test') {
    return (
      <p className="mt-3 text-xs text-subtle-foreground" data-testid="misa-amis-push-needs-test">
        {t('needsTest')}
      </p>
    );
  }
  const done = send.data;
  return (
    <div className="mt-3 rounded-md border border-border p-2" data-testid="misa-amis-push-confirm">
      {/* A status region that exists before its text does, so a screen reader announces the result without moving focus. */}
      <div role="status">
        {done && (
          <p className="text-foreground" data-testid="misa-amis-push-done">
            {confirmedAnything(done) || done.revised > 0 ? t('done', { queued: String(done.queued), requeued: String(done.requeued), already: String(done.already), revised: String(done.revised) }) : t('nothingNew')}
          </p>
        )}
      </div>
      {!done && (
        <>
          <ConfirmDialog
            disabled={send.isPending}
            title={t('confirmTitle')}
            description={t('confirmAsk', { count: result.vouchers })}
            confirm={t('confirmYes')}
            cancel={t('cancel')}
            render={
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                loading={send.isPending}
                disabled={send.isPending}
                data-testid="misa-amis-push-start"
              />
            }
            onConfirm={() => send.mutate()}
          >
            {t('confirm', { count: result.vouchers })}
          </ConfirmDialog>
          <p className="mt-1 text-xs text-subtle-foreground">{t('confirmNote')}</p>
          {!checkIsYoung(result.matchCheck.checkedAt, Date.now()) && (
            <p className="mt-1 text-xs text-muted-foreground" data-testid="misa-amis-push-check-first">
              {t('checkFirst')}
            </p>
          )}
        </>
      )}
      {send.error && (
        <div className="mt-1" data-testid="misa-amis-push-error">
          <ErrorText>{errorMessage(send.error)}</ErrorText>
        </div>
      )}
    </div>
  );
}

const STATE_VARIANT = { queued: 'outline', sending: 'outline', sent: 'outline', accepted: 'secondary', refused: 'destructive', ambiguous: 'outline', failed: 'destructive' } as const;

const INTERNAL_REASON_KEYS = new Map<string, `reasons.${'MATCH_STALE' | 'MATCH_UNREAD' | 'STALE' | 'CONFIRMED_IN_AMIS' | 'NOT_IN_AMIS'}`>([
  ['MATCH_STALE', 'reasons.MATCH_STALE'],
  ['MATCH_UNREAD', 'reasons.MATCH_UNREAD'],
  ['STALE', 'reasons.STALE'],
  ['CONFIRMED_IN_AMIS', 'reasons.CONFIRMED_IN_AMIS'],
  ['NOT_IN_AMIS', 'reasons.NOT_IN_AMIS'],
]);

const formatPushReason = (reason: string, t: ReturnType<typeof useTranslations<'misaAmisPush'>>): string => {
  const key = INTERNAL_REASON_KEYS.get(reason);
  return key ? t(key) : reason;
};

const showPushReason = (row: MisaAmisPushRow): boolean =>
  Boolean(row.reason) && (row.state === 'refused' || row.state === 'failed' || ((row.state === 'sent' || row.state === 'accepted') && row.reason === 'CONFIRMED_IN_AMIS'));

function PushRow({ row, connectionId, canManage, now }: { row: MisaAmisPushRow; connectionId: string; canManage: boolean; now: number }) {
  const t = useTranslations('misaAmisPush');
  const f = useFormat();
  const [outcome, setOutcome] = useState<'in_amis' | 'not_in_amis' | null>(null);
  const resolve = useMutation({
    mutationFn: (o: 'in_amis' | 'not_in_amis') => client.misaAmis.pushes.resolve({ connectionId, orgRefid: row.orgRefid, outcome: o }),
    onSuccess: async () => {
      setOutcome(null);
      await refresh();
    },
  });
  const settle = canManage && canSettle(row, now);
  return (
    <li className="py-2" data-testid="misa-amis-push-row">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">{row.orgRefno}</span>
        {row.part > 1 && <span className="text-xs text-muted-foreground">{t('part', { part: String(row.part) })}</span>}
        <Badge variant={STATE_VARIANT[row.state]} data-testid="misa-amis-push-state">
          {t(`state.${row.state}`)}
        </Badge>
        {row.attempts > 1 && <span className="text-xs text-muted-foreground">{t('attempts', { count: String(row.attempts) })}</span>}
        <span className="ml-auto text-xs text-subtle-foreground">{t('changedAt', { when: f.dateTime(row.changedAt) })}</span>
      </div>
      {row.reason && showPushReason(row) && (
        <p className="mt-1 break-words text-xs text-muted-foreground" data-testid="misa-amis-push-reason">
          {row.state === 'refused' ? `${t('refusedNote')} ` : ''}
          {formatPushReason(row.reason, t)}
        </p>
      )}
      {settle && (
        <div className="mt-1" data-testid="misa-amis-push-settle">
          <p className="text-xs text-muted-foreground">{t('settleHint')}</p>
          <div className="mt-1 flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              disabled={resolve.isPending}
              aria-label={`${t('inAmis')}: ${row.orgRefno}`}
              onClick={() => setOutcome('in_amis')}
            >
              {t('inAmis')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              disabled={resolve.isPending}
              aria-label={`${t('notInAmis')}: ${row.orgRefno}`}
              onClick={() => setOutcome('not_in_amis')}
            >
              {t('notInAmis')}
            </Button>
          </div>
          <ConfirmDialog
            open={outcome !== null}
            onOpenChange={(next) => {
              if (!next) setOutcome(null);
            }}
            title={t('settleConfirmTitle')}
            description={outcome ? t('settleAsk', { no: row.orgRefno, outcome: t(`outcome.${outcome}`) }) : ''}
            confirm={t('settleYes')}
            cancel={t('cancel')}
            onConfirm={() => {
              if (outcome) resolve.mutate(outcome);
            }}
          />
        </div>
      )}
      {resolve.error && <ErrorText>{errorMessage(resolve.error)}</ErrorText>}
    </li>
  );
}

/** What was sent through one connection, newest first (the server's order), read by every member. Only an owner or admin sees the buttons that settle a row. */
export function MisaAmisPushList({ connectionId, canManage }: { connectionId: string; canManage: boolean }) {
  const t = useTranslations('misaAmisPush');
  // States change in the worker, not on this screen: while a row is waiting for MISA the list is read again every 15 seconds.
  const rows = useQuery({ ...orpc.misaAmis.pushes.list.queryOptions({ input: { connectionId } }), refetchInterval: (query) => (openRows(query.state.data ?? []) > 0 ? PUSH_REFRESH_MS : false) });
  const list = rows.data ?? [];
  // Read once per render of the list: a row crossing the 24 hours while the screen is open shows its buttons at the next refetch, and the server checks the age again anyway.
  const now = Date.now();
  return (
    <DisclosureCard
      title={t('listTitle')}
      badge={openRows(list) > 0 ? <span className="text-xs font-normal text-muted-foreground">{t('listOpen', { count: String(openRows(list)) })}</span> : undefined}
      keepMounted
      className="mt-3"
      data-testid="misa-amis-pushes"
    >
      <p className="text-muted-foreground">{t('listHint')}</p>
      {rows.error ? (
        <ErrorText>{errorMessage(rows.error)}</ErrorText>
      ) : list.length === 0 ? (
        <p className="mt-2 text-subtle-foreground" data-testid="misa-amis-pushes-empty">
          {t('listEmpty')}
        </p>
      ) : (
        <ul className="mt-2 divide-y">
          {list.map((row) => (
            <PushRow key={row.id} row={row} connectionId={connectionId} canManage={canManage} now={now} />
          ))}
        </ul>
      )}
    </DisclosureCard>
  );
}
