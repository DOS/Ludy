import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { fiscalYearOfDate, vietnamToday } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { ErrorText, LoadError } from '../components/ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';

// Asks for the year-end closing (#889), kết chuyển: the kernel builds the entry from the ledger (classes 5 to 8 to 911,
// the result to 4212, dated on the fiscal year's last day) as a general journal voucher that an owner or admin approves
// in the Inbox (R3, four-eyes, fresh MFA). The fiscal year must have ended; the last ended one is offered first.
export function YearClosingFormCard({ slug, onClose }: { slug: string; onClose: () => void }) {
  const root = useTranslations();
  const t = useTranslations('yearClosing');
  const taxProfile = useQuery(orpc.org.taxProfile.queryOptions());
  const fyEndMonth = taxProfile.data?.fiscalYearEndMonth ?? 12;
  const lastYear = fiscalYearOfDate(vietnamToday(), fyEndMonth) - 1;
  const years = Array.from({ length: 5 }, (_, i) => lastYear - i);
  const [pickedYear, setPickedYear] = useState<number | null>(null);
  const [submittedYear, setSubmittedYear] = useState<number | null>(null);
  const year = pickedYear ?? lastYear;
  // One key per form: a retry of the same request returns the same proposal.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const request = useMutation(orpc.inbox.request.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  // Each entity closes its own books (#1280): the one chosen in the shell.
  const entity = useChosenEntity();

  if (request.data) {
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
          setSubmittedYear(year);
          request.mutate({ command: 'finance.closing.record', idempotencyKey, input: { year, legalEntityId: entity.legalEntityId } });
        }}
      >
        <div>
          <h2 className="text-sm font-semibold">{t('title')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('intro')}</p>
        </div>
        <p className="sr-only" role="status" aria-live="polite" data-testid="year-closing-live-status">
          {taxProfile.isSuccess ? `${t('year')}: ${year}` : ''}
        </p>
        {taxProfile.isPending ? (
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
              disabled={request.isPending || !taxProfile.isSuccess}
            >
              {years.map((y) => (
                <NativeSelectOption key={y} value={String(y)}>
                  {y}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        )}
        {taxProfile.isError && (
          <div className="accounting-panel-reveal">
            <LoadError error={taxProfile.error} refetch={taxProfile.refetch} isFetching={taxProfile.isFetching} />
          </div>
        )}
        {request.error && (
          <div className="accounting-panel-reveal">
            <ErrorText>{errorMessage(request.error)}</ErrorText>
          </div>
        )}
        <div className="flex gap-2">
          <Button
            loading={request.isPending}
            type="submit"
            className="max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={request.isPending || !entity.ready || !taxProfile.isSuccess}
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
