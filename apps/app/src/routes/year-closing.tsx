// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { fiscalYearOfDate, isGlobalPack, vietnamToday } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { ErrorText, LoadError } from '../components/ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { effectiveFiscalYearEndMonth } from '../lib/legal-entity-choice.ts';

// Asks for the year-end closing (#889), kết chuyển: the kernel builds the entry from the ledger (classes 5 to 8 to 911
// and 4212 on Vietnam books, or 4000-8000 to 8900 and 3200 on Global books, dated on the fiscal year's last day) as a
// general journal voucher that an owner or admin approves in the Inbox (R3, four-eyes, fresh MFA). The fiscal year must
// have ended; the last ended one is offered first.
export function YearClosingFormCard({ slug, onClose }: { slug: string; onClose: () => void }) {
  const root = useTranslations();
  const t = useTranslations('yearClosing');
  // Each entity closes its own books (#1280): the one chosen in the shell.
  const entity = useChosenEntity();
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never leak a previous org's Global pack or year-closing state across a tenant switch.
  const orgMatchesSlug = org.data?.slug === slug;
  const orgMismatch = org.data?.slug !== undefined && org.data.slug !== slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const taxProfile = useQuery({ ...orpc.org.taxProfile.queryOptions(), enabled: !orgMismatch });
  const fyEndMonth = effectiveFiscalYearEndMonth(
    entity.entities,
    entity.legalEntityId,
    orgMismatch ? undefined : taxProfile.data?.fiscalYearEndMonth,
  );
  const lastYear = fiscalYearOfDate(vietnamToday(), fyEndMonth) - 1;
  const years = Array.from({ length: 5 }, (_, i) => lastYear - i);
  const [pickedYear, setPickedYear] = useState<number | null>(null);
  const [submittedYear, setSubmittedYear] = useState<number | null>(null);
  const [submittedScope, setSubmittedScope] = useState<{ slug: string; legalEntityId: string | null } | null>(null);
  // One key per form scope: a retry of the same request returns the same proposal.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const request = useMutation(orpc.inbox.request.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  const [seenScope, setSeenScope] = useState(() => ({ slug, legalEntityId: entity.legalEntityId }));
  if (seenScope.slug !== slug || seenScope.legalEntityId !== entity.legalEntityId) {
    setSeenScope({ slug, legalEntityId: entity.legalEntityId });
    setPickedYear(null);
    setSubmittedYear(null);
    setSubmittedScope(null);
    setIdempotencyKey(crypto.randomUUID());
  }
  const prevScopeRef = useRef({ slug, legalEntityId: entity.legalEntityId });
  const resetRequest = request.reset;
  useEffect(() => {
    if (prevScopeRef.current.slug !== slug || prevScopeRef.current.legalEntityId !== entity.legalEntityId) {
      prevScopeRef.current = { slug, legalEntityId: entity.legalEntityId };
      resetRequest();
    }
  }, [slug, entity.legalEntityId, resetRequest]);
  const year = pickedYear !== null && years.includes(pickedYear) ? pickedYear : lastYear;
  const submittedScopeMatches =
    submittedScope !== null && submittedScope.slug === slug && submittedScope.legalEntityId === entity.legalEntityId;

  if (!orgMismatch && submittedScopeMatches && request.data) {
    return (
      <Alert role="status" aria-live="polite" className="accounting-panel-reveal mb-6" data-testid="year-closing-live-status">
        <AlertDescription>
          {t('created', { year: String(submittedYear ?? year) })}{' '}
          <Link
            to="/$slug/inbox/$id"
            params={{ slug, id: request.data.proposalId }}
            className="inline-flex items-center rounded-sm text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
          >
            {t('viewProposal')}
          </Link>
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <Card className="accounting-entry-reveal mb-6 block p-4">
      <form
        className="space-y-4"
        aria-label={t('title')}
        onSubmit={(event) => {
          event.preventDefault();
          if (orgMismatch || !entity.ready || !taxProfile.isSuccess) return;
          setSubmittedYear(year);
          setSubmittedScope({ slug, legalEntityId: entity.legalEntityId });
          request.mutate({ command: 'finance.closing.record', idempotencyKey, input: { year, legalEntityId: entity.legalEntityId } });
        }}
      >
        <div>
          <h2 className="text-sm font-semibold">{t('title')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground" data-testid="year-closing-intro">
            {isGlobalOrg ? t('introGlobal') : t('intro')}
          </p>
        </div>
        <p className="sr-only" role="status" aria-live="polite" data-testid="year-closing-live-status">
          {!orgMismatch && taxProfile.isSuccess ? `${t('year')}: ${year}` : ''}
        </p>
        {taxProfile.isPending || orgMismatch ? (
          <div aria-busy="true" className="accounting-shimmer space-y-1.5" data-testid="year-closing-skeleton">
            <span className="sr-only">{root('common.loading')}</span>
            <Skeleton className="h-3.5 w-20" />
            <Skeleton className="h-11 w-32 rounded-lg md:h-8" />
          </div>
        ) : (
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('year')}</span>
            <NativeSelect
              className="mt-1 w-32 max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              value={String(year)}
              onChange={(e) => setPickedYear(Number(e.target.value))}
              disabled={request.isPending || !taxProfile.isSuccess || orgMismatch}
            >
              {years.map((y) => (
                <NativeSelectOption key={y} value={String(y)}>
                  {y}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        )}
        {!orgMismatch && taxProfile.isError && (
          <div className="accounting-panel-reveal">
            <LoadError error={taxProfile.error} refetch={taxProfile.refetch} isFetching={taxProfile.isFetching} />
          </div>
        )}
        {!orgMismatch && submittedScopeMatches && request.error && (
          <div className="accounting-panel-reveal">
            <ErrorText>{errorMessage(request.error)}</ErrorText>
          </div>
        )}
        <div className="flex gap-2">
          <Button
            loading={request.isPending}
            type="submit"
            className="max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={request.isPending || !entity.ready || !taxProfile.isSuccess || orgMismatch}
          >
            {t('submit')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onClose}
            disabled={request.isPending}
          >
            {root('common.cancel')}
          </Button>
        </div>
      </form>
    </Card>
  );
}
