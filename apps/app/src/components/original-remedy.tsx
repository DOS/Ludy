// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { InboxOriginal } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { orpc, queryClient } from '../lib/api.ts';
import { useFormat } from '../i18n/provider.tsx';
import { MAX_REASON_LENGTH, defaultReversalDate, reversalErrorMessage, reversalFormError } from '../lib/reversal.ts';
import { DateInput } from './date-input.tsx';

// What a person may do about an original (XML) that differs from its posted invoice or is not verified (#2376 B2): reverse the posting, then read the original again. Both are commands that already exist
// (the reversal is asked through inbox.request and approved like any posting, which also voids the document; the re-read makes a new pending proposal from the original), and each is pressed by a person.
// The card is shown only where the answer says a step is open or why none is: a locked period or a posting with no entry to reverse says so in fixed words and leaves the correction to the accountant. A read
// that changes nothing until a button is pressed.
const REQUESTERS = ['owner', 'admin', 'member'];
const needsLook = (original: Pick<InboxOriginal, 'differs' | 'signature'>): boolean => original.differs || original.signature?.status !== 'verified';

function ReverseForm({ entryId, entryDate, slug }: { entryId: string; entryDate: string; slug: string }) {
  const root = useTranslations();
  const locale = useLocale();
  const t = useTranslations('inboxDetail.originalRemedy');
  const f = useFormat();
  const [date, setDate] = useState(() => defaultReversalDate(entryDate));
  const [reason, setReason] = useState(() => t('reasonDefault'));
  const [touched, setTouched] = useState(false);
  // One key per form: a retry of the same request returns the same proposal.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const request = useMutation(orpc.inbox.request.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  const problem = reversalFormError({ entryDate: date, reason }, entryDate, root, f.date);
  if (request.data) {
    return (
      <Alert className="mt-2" data-testid="original-remedy-requested">
        <AlertDescription>
          {root('reversal.created')}{' '}
          <Link to="/o/$slug/inbox/$id" params={{ slug, id: request.data.proposalId }} className="text-link underline">
            {root('reversal.viewProposal')}
          </Link>
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <form
      className="mt-2 space-y-3 rounded-lg border bg-muted/40 p-3"
      data-testid="original-remedy-form"
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (problem) return;
        request.mutate({ command: 'finance.journal.reverse', input: { entryId, entryDate: date, reason: reason.trim() }, idempotencyKey });
      }}
    >
      <p className="text-sm text-foreground">{t('step1')}</p>
      <label className="block text-xs">
        <span className="text-subtle-foreground">{root('reversal.date')}</span>
        <DateInput required min={entryDate} value={date} onChange={setDate} className="mt-1 w-44" />
      </label>
      <label className="block text-xs">
        <span className="text-subtle-foreground">{root('reversal.reason')}</span>
        <Input required maxLength={MAX_REASON_LENGTH} value={reason} onChange={(e) => setReason(e.target.value)} className="mt-1" />
      </label>
      {touched && problem && (
        <p className="text-xs text-destructive" role="alert">
          {problem}
        </p>
      )}
      {request.error !== null && (
        <p className="text-xs break-words text-destructive" role="alert">
          {reversalErrorMessage(request.error, root, locale)}
        </p>
      )}
      <Button type="submit" size="sm" loading={request.isPending}>
        {root('reversal.submit')}
      </Button>
    </form>
  );
}

function Reread({ fileId, filename, proposalId, slug, canAct }: { fileId: string; filename: string; proposalId: string | null; slug: string; canAct: boolean }) {
  const t = useTranslations('inboxDetail.originalRemedy');
  const reread = useMutation(orpc.files.reextract.mutationOptions({ onSuccess: async () => void (await queryClient.invalidateQueries()) }));
  return (
    <li className="space-y-1" data-testid="original-remedy-reread">
      <p className="text-sm font-medium break-all text-foreground">{filename}</p>
      {proposalId ? (
        <p className="text-sm text-foreground">
          {t('rereadDone')}{' '}
          <Link to="/o/$slug/inbox/$id" params={{ slug, id: proposalId }} className="text-link underline">
            {t('viewProposal')}
          </Link>
        </p>
      ) : canAct ? (
        <>
          {reread.isSuccess ? (
            <p className="text-sm text-foreground" role="status" data-testid="original-remedy-reread-queued">
              {t('rereadQueued')}
            </p>
          ) : (
            <Button size="sm" variant="outline" loading={reread.isPending} onClick={() => reread.mutate({ fileId, idempotencyKey: crypto.randomUUID() })}>
              {t('reread')}
            </Button>
          )}
          {reread.error !== null && (
            <p className="text-xs break-words text-destructive" role="alert">
              {t('rereadRefused')}
            </p>
          )}
        </>
      ) : null}
    </li>
  );
}

export function OriginalRemedy({
  proposalId,
  slug,
  role,
  originals,
}: {
  proposalId: string;
  slug: string;
  role: string | null | undefined;
  originals: readonly Pick<InboxOriginal, 'differs' | 'signature'>[];
}) {
  const t = useTranslations('inboxDetail.originalRemedy');
  const f = useFormat();
  const enabled = originals.some(needsLook);
  const remedy = useQuery({ ...orpc.originals.remedy.queryOptions({ input: { proposalId } }), enabled, retry: false, staleTime: 30_000, refetchOnWindowFocus: false });
  const data = remedy.data;
  if (!enabled || !data) return null;
  const canAct = Boolean(role && REQUESTERS.includes(role));
  return (
    <Card className="mb-4 block space-y-3 p-4" data-testid="original-remedy-card">
      <div>
        <h2 className="text-sm font-medium text-foreground">{t('title')}</h2>
        <p className="text-xs text-subtle-foreground">{t('hint')}</p>
      </div>
      {data.state === 'can_reverse' &&
        (canAct ? <ReverseForm entryId={data.entryId} entryDate={data.entryDate} slug={slug} /> : <p className="text-sm text-muted-foreground">{t('viewerNote')}</p>)}
      {data.state === 'reversal_pending' && (
        <p className="text-sm text-foreground" data-testid="original-remedy-pending">
          {t('pending')}{' '}
          <Link to="/o/$slug/inbox/$id" params={{ slug, id: data.reversalProposalId }} className="text-link underline">
            {t('viewProposal')}
          </Link>
        </p>
      )}
      {data.state === 'locked' && (
        <p className="text-sm text-foreground" data-testid="original-remedy-locked">
          {t('locked', { date: f.date(data.lockedThrough) })}
        </p>
      )}
      {data.state === 'declared' && (
        <p className="text-sm text-foreground" data-testid="original-remedy-declared">
          {t('declared', { period: data.period })}
        </p>
      )}
      {data.state === 'cannot' && (
        <p className="text-sm text-foreground" data-testid="original-remedy-cannot">
          {t('cannot')}
        </p>
      )}
      {data.state === 'voided' && (
        <>
          <p className="text-sm text-foreground">{t('voided')}</p>
          <ul className="space-y-3">
            {data.originals.map((o) => (
              <Reread key={o.fileId} fileId={o.fileId} filename={o.filename} proposalId={o.rereadProposalId} slug={slug} canAct={canAct} />
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}
