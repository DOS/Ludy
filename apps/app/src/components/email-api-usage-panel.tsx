// SPDX-License-Identifier: AGPL-3.0-only
// External Email API v1 observability dashboard and daily usage monitor (#10559).
// Owner/admin read view for today's UTC daily send counter against api_daily_send_cap,
// 30-day delivery health counters, and paginated PII-masked source = 'email.api_v1' messages.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  EMAIL_API_USAGE_DEFAULT_LIMIT,
  EMAIL_API_USAGE_MAX_OFFSET,
  EMAIL_MESSAGE_STATUSES,
  type EmailApiUsageCounts,
  type EmailMessageStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { EmailApiPlaygroundCard } from './email-api-playground-card.tsx';
import { CoworkerAttribution } from './proposal-surface.tsx';
import { CardSkeleton, Empty, ErrorText, Field, LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

const PAGE_SIZE = EMAIL_API_USAGE_DEFAULT_LIMIT;
const MIN_API_DAILY_CAP = 1;
const MAX_API_DAILY_CAP = 1_000_000;

const STATUS_BADGE_VARIANT: Record<EmailMessageStatus, 'outline' | 'secondary' | 'destructive'> = {
  queued: 'outline',
  scheduled: 'outline',
  sending: 'outline',
  sent: 'secondary',
  delivered: 'secondary',
  bounced: 'destructive',
  complained: 'destructive',
  suppressed: 'outline',
  failed: 'destructive',
  ambiguous: 'outline',
  cancelled: 'outline',
};

type SummaryCounterKey = keyof EmailApiUsageCounts;

const PRIMARY_COUNTER_KEYS: readonly SummaryCounterKey[] = [
  'total',
  'queued',
  'sent',
  'delivered',
  'bounced',
  'complained',
  'failed',
];

const EXTRA_NON_ZERO_COUNTER_KEYS: readonly SummaryCounterKey[] = [
  'scheduled',
  'sending',
  'suppressed',
  'ambiguous',
  'cancelled',
];

export interface EmailApiUsagePanelProps {
  orgSlug?: string | undefined;
}

export function EmailApiUsagePanel({ orgSlug }: EmailApiUsagePanelProps) {
  const t = useTranslations('email.apiUsage');
  const tMessages = useTranslations('email.messages');
  const { dateTime } = useFormat();
  const aiAvailability = useAiAvailability('email');

  const [status, setStatus] = useState<EmailMessageStatus | ''>('');
  const [offset, setOffset] = useState(0);
  const [capDraft, setCapDraft] = useState<string | null>(null);
  const [capValidationError, setCapValidationError] = useState<string | null>(null);

  const capInputId = useId();
  const statusSelectId = useId();

  const overview = useQuery(
    orpc.email.apiUsageOverview.queryOptions({
      input: {
        ...(status ? { status } : {}),
        limit: PAGE_SIZE,
        offset,
      },
    }),
  );

  const updateCap = useMutation(
    orpc.email.updateMarketingSetting.mutationOptions({
      onSuccess: async () => {
        setCapDraft(null);
        setCapValidationError(null);
        toast(t('capUpdatedToast'));
        await queryClient.invalidateQueries({ queryKey: orpc.email.apiUsageOverview.key() });
        await queryClient.invalidateQueries({ queryKey: orpc.email.marketingStatus.key() });
      },
    }),
  );

  const data = overview.data;
  const capInput = capDraft ?? (data ? String(data.dailySendCap) : '');

  const handleCapSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const raw = capInput.trim();
    if (!/^\d+$/.test(raw)) {
      updateCap.reset();
      setCapValidationError(t('capInvalidError'));
      return;
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(parsed) || parsed < MIN_API_DAILY_CAP || parsed > MAX_API_DAILY_CAP) {
      updateCap.reset();
      setCapValidationError(t('capInvalidError'));
      return;
    }
    setCapValidationError(null);
    updateCap.mutate({
      apiDailySendCap: parsed,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  if (overview.isError) {
    return (
      <div className="space-y-4" data-testid="email-api-usage-panel">
        <LoadError error={overview.error} refetch={overview.refetch} isFetching={overview.isFetching} />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="space-y-4" data-testid="email-api-usage-panel">
        <CardSkeleton />
      </div>
    );
  }

  const rawPercent = data.dailySendCap > 0 ? Math.round((data.todaySentCount / data.dailySendCap) * 100) : 0;
  const clampedPercent = Math.min(100, Math.max(0, rawPercent));
  const atOrOverCap = data.todaySentCount >= data.dailySendCap;
  const nearCap = !atOrOverCap && rawPercent >= 80;

  const visibleCounterKeys: SummaryCounterKey[] = [
    ...PRIMARY_COUNTER_KEYS,
    ...EXTRA_NON_ZERO_COUNTER_KEYS.filter((key) => data.counts[key] > 0),
  ];

  const pageFrom = data.messages.length === 0 ? 0 : offset + 1;
  const pageTo = offset + data.messages.length;
  const canPrev = offset > 0 && !overview.isFetching;
  const canNext =
    !overview.isFetching &&
    offset + PAGE_SIZE < data.filteredTotal &&
    offset + PAGE_SIZE <= EMAIL_API_USAGE_MAX_OFFSET;

  return (
    <div className="space-y-4" data-testid="email-api-usage-panel">
      <Card padding="md" className="space-y-4" data-testid="email-api-daily-usage-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-medium text-foreground">{t('dailyUsageTitle')}</h2>
              <Badge variant="outline" className="tabular-nums" data-testid="email-api-utc-day">
                {t('utcDayLabel', { day: data.utcDay })}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground" data-testid="email-api-daily-scope-note">
              {t('dailyUsageScopeNote')}
            </p>
          </div>
          {orgSlug && (
            <a
              href={`/${encodeURIComponent(orgSlug)}/settings/connections#org-api-keys`}
              className="inline-flex min-h-11 items-center rounded-sm px-1 text-sm font-medium text-link underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              data-testid="email-api-keys-link"
            >
              {t('manageApiKeysLink')}
            </a>
          )}
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-lg font-semibold text-foreground tabular-nums" data-testid="email-api-daily-counter">
              {t('dailyCounterReadout', {
                sent: String(data.todaySentCount),
                cap: String(data.dailySendCap),
              })}
            </p>
            <span
              className={`text-sm font-medium tabular-nums ${
                atOrOverCap ? 'text-destructive' : nearCap ? 'text-warning' : 'text-muted-foreground'
              }`}
              data-testid="email-api-daily-percent"
            >
              {t('utilizationPercent', { percent: String(rawPercent) })}
            </span>
          </div>
          <div
            role="progressbar"
            aria-label={t('dailyUsageProgressLabel')}
            aria-valuemin={0}
            aria-valuemax={data.dailySendCap}
            aria-valuenow={Math.min(data.todaySentCount, data.dailySendCap)}
            aria-valuetext={t('utilizationPercent', { percent: String(rawPercent) })}
            className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
            data-testid="email-api-utilization-bar"
          >
            <div
              className={`h-full rounded-full transition-all ${
                atOrOverCap ? 'bg-destructive' : nearCap ? 'bg-warning' : 'bg-primary'
              }`}
              style={{ width: `${clampedPercent}%` }}
            />
          </div>
        </div>

        <form className="flex flex-wrap items-end gap-3 border-t border-border pt-3" onSubmit={handleCapSubmit} noValidate>
          <Field
            label={t('capInputLabel')}
            hint={t('capInputHint')}
            error={capValidationError}
            id={capInputId}
            className="min-w-48"
          >
            {(control) => (
              <Input
                {...control}
                type="number"
                inputMode="numeric"
                min={MIN_API_DAILY_CAP}
                max={MAX_API_DAILY_CAP}
                step={1}
                className="min-h-11 w-40 tabular-nums"
                data-testid="email-api-cap-input"
                value={capInput}
                onChange={(e) => {
                  setCapDraft(e.target.value);
                  if (capValidationError) setCapValidationError(null);
                  if (updateCap.error) updateCap.reset();
                }}
              />
            )}
          </Field>
          <Button
            type="submit"
            variant="outline"
            className={TOUCH_BUTTON}
            data-testid="email-api-cap-save"
            disabled={updateCap.isPending}
          >
            {t('capSaveButton')}
          </Button>
        </form>
        {updateCap.error && <ErrorText>{errorMessage(updateCap.error)}</ErrorText>}
      </Card>

      <Card padding="md" className="space-y-3" data-testid="email-api-limits-policy-card">
        <div className="space-y-1">
          <h2 className="text-base font-medium text-foreground">{t('limitsPolicyTitle')}</h2>
          <p className="text-xs text-muted-foreground">{t('limitsPolicyHeadersHint')}</p>
        </div>
        <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-4" data-testid="email-api-limits-policy-grid">
          <div className="rounded-lg border border-border bg-background p-3">
            <dt className="text-xs text-muted-foreground">{t('limitsPolicyIpLabel')}</dt>
            <dd className="mt-1 text-sm font-semibold text-foreground tabular-nums">{t('limitsPolicyIpValue')}</dd>
          </div>
          <div className="rounded-lg border border-border bg-background p-3">
            <dt className="text-xs text-muted-foreground">{t('limitsPolicyKeyLabel')}</dt>
            <dd className="mt-1 text-sm font-semibold text-foreground tabular-nums">{t('limitsPolicyKeyValue')}</dd>
          </div>
          <div className="rounded-lg border border-border bg-background p-3">
            <dt className="text-xs text-muted-foreground">{t('limitsPolicyBodyLabel')}</dt>
            <dd className="mt-1 text-sm font-semibold text-foreground tabular-nums">{t('limitsPolicyBodyValue')}</dd>
          </div>
          <div className="rounded-lg border border-border bg-background p-3">
            <dt className="text-xs text-muted-foreground">{t('limitsPolicyIdempotencyLabel')}</dt>
            <dd className="mt-1 text-sm font-semibold text-foreground tabular-nums">{t('limitsPolicyIdempotencyValue')}</dd>
          </div>
        </dl>
      </Card>

      <Card padding="md" className="space-y-3" data-testid="email-api-counts-card">
        <div className="space-y-1">
          <h2 className="text-base font-medium text-foreground">
            {t('countsTitle', { days: String(data.windowDays) })}
          </h2>
          <p className="text-xs text-muted-foreground">{t('countsScopeNote')}</p>
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-7" data-testid="email-api-counts-grid">
          {visibleCounterKeys.map((key) => {
            const label = key === 'total' ? t('countTotal') : tMessages(`statuses.${key}`);
            const isAlert = (key === 'bounced' || key === 'complained' || key === 'failed') && data.counts[key] > 0;
            return (
              <div
                key={key}
                className="rounded-lg border border-border bg-background p-3"
                data-testid={`email-api-count-${key}`}
              >
                <p className="text-xs text-muted-foreground">{label}</p>
                <p className={`mt-1 text-xl font-semibold tabular-nums ${isAlert ? 'text-destructive' : 'text-foreground'}`}>
                  {data.counts[key]}
                </p>
              </div>
            );
          })}
        </div>
      </Card>

      {aiAvailability.status === 'ready' && (
        <Card padding="md" className="space-y-1" data-testid="email-api-coworker-card">
          <CoworkerAttribution
            coworker="marketing"
            badgeLabel={t('coworkerReadOnlyBadge')}
            badgeVariant="secondary"
            source={t('coworkerScopeDescription')}
            sourceTestId="email-api-coworker-scope"
          />
        </Card>
      )}

      <Card padding="md" className="space-y-3" data-testid="email-api-messages-card">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-base font-medium text-foreground">{t('messagesTitle')}</h2>
            <p className="text-xs text-muted-foreground">{t('messagesSubtitle')}</p>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <label htmlFor={statusSelectId} className="block text-xs font-medium text-foreground">
                {t('statusFilterLabel')}
              </label>
              <NativeSelect
                id={statusSelectId}
                className="min-h-11"
                data-testid="email-api-status-filter"
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value as EmailMessageStatus | '');
                  setOffset(0);
                }}
              >
                <NativeSelectOption value="">{tMessages('allStatuses')}</NativeSelectOption>
                {EMAIL_MESSAGE_STATUSES.map((s) => (
                  <NativeSelectOption key={s} value={s}>
                    {tMessages(`statuses.${s}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <Button
              type="button"
              variant="outline"
              className={TOUCH_BUTTON}
              data-testid="email-api-refresh"
              disabled={overview.isFetching}
              onClick={() => void overview.refetch()}
            >
              {t('refreshButton')}
            </Button>
          </div>
        </div>

        <p className="text-xs text-muted-foreground tabular-nums" role="status" data-testid="email-api-pagination-status">
          {data.messages.length === 0
            ? t('totalMatching', { count: String(data.filteredTotal) })
            : t('paginationSummary', {
                from: String(pageFrom),
                to: String(pageTo),
                total: String(data.filteredTotal),
              })}
        </p>

        {data.messages.length === 0 ? (
          <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
        ) : (
          <Table>
            <TableCaption className="sr-only">{t('tableCaption')}</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('colStatus')}</TableHead>
                <TableHead scope="col">{t('colTemplateKey')}</TableHead>
                <TableHead scope="col">{t('colRecipient')}</TableHead>
                <TableHead scope="col">{t('colErrorCode')}</TableHead>
                <TableHead scope="col">{t('colCreatedAt')}</TableHead>
                <TableHead scope="col">{t('colSentAt')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.messages.map((msg) => (
                <TableRow key={msg.id} data-testid="email-api-message-row">
                  <TableCell>
                    <Badge variant={STATUS_BADGE_VARIANT[msg.status]}>{tMessages(`statuses.${msg.status}`)}</Badge>
                  </TableCell>
                  <TableCell className="font-mono text-xs text-foreground">{msg.templateKey}</TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {msg.recipientMasked ?? tMessages('purgedRecipient')}
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">{msg.errorCode ?? '-'}</TableCell>
                  <TableCell className="text-xs text-muted-foreground tabular-nums">{dateTime(msg.createdAt)}</TableCell>
                  <TableCell className="text-xs text-muted-foreground tabular-nums">
                    {msg.sentAt ? dateTime(msg.sentAt) : '-'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            className={TOUCH_BUTTON}
            data-testid="email-api-prev-page"
            disabled={!canPrev}
            onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
          >
            {t('prevPage')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={TOUCH_BUTTON}
            data-testid="email-api-next-page"
            disabled={!canNext}
            onClick={() => setOffset((prev) => Math.min(EMAIL_API_USAGE_MAX_OFFSET, prev + PAGE_SIZE))}
          >
            {t('nextPage')}
          </Button>
        </div>
      </Card>

      <EmailApiPlaygroundCard orgSlug={orgSlug} />
    </div>
  );
}
