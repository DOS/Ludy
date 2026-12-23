// SPDX-License-Identifier: AGPL-3.0-only
// The bank lines a voucher settles, after the fact (#2385): for an account and month, each matched line with its voucher,
// who approved it and how its party was found (the matcher's suggestion with its reason, or the person's own choice).
// Undoing a match is the ordinary reversal: it asks for a reversing entry through a proposal that someone approves, and
// the line opens again once it is posted; a posted voucher is never edited.
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamToday, type BankMatchedLine } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useMatchText } from '../components/bank-match-text.ts';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { DateInput } from '../components/date-input.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { DataTable, Empty, ErrorText, LoadError, PageCanvas, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

const NUM = 'text-right tabular-nums';

// 'YYYY-MM' of today in Vietnam.
const thisMonth = () => vietnamToday().slice(0, 7);

function Undo({ item, slug }: { item: BankMatchedLine; slug: string }) {
  const t = useTranslations('bank.matched');
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [asked, setAsked] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [sending, setSending] = useState(false);
  // The reversal is dated today, never before the voucher it undoes.
  const entryDate = vietnamToday() > item.voucher.date ? vietnamToday() : item.voucher.date;

  async function send() {
    setSending(true);
    setError(null);
    try {
      const result = await client.inbox.request({
        command: 'finance.journal.reverse',
        idempotencyKey: crypto.randomUUID(),
        input: { entryId: item.voucher.journalEntryId, entryDate, reason: reason.trim() },
      });
      setAsked(result.proposalId);
      await queryClient.invalidateQueries();
    } catch (failure) {
      setError(failure);
    } finally {
      setSending(false);
    }
  }

  if (asked !== null) {
    return (
      <p className="accounting-panel-reveal text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="undo-asked">
        {t('undoAsked')}{' '}
        <Link
          to="/$slug/inbox/$id"
          params={{ slug, id: asked }}
          className="inline-flex items-center rounded-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 pointer-coarse:min-h-11"
        >
          {t('openProposal')}
        </Link>
      </p>
    );
  }
  if (!open) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="max-md:min-h-11 pointer-coarse:min-h-11"
        aria-label={t('undoFor', { code: item.voucher.code })}
        onClick={() => setOpen(true)}
      >
        {t('undo')}
      </Button>
    );
  }
  return (
    <div className="accounting-panel-reveal flex flex-wrap items-center gap-2">
      <Input
        aria-label={t('undoReason')}
        placeholder={t('undoReason')}
        className="w-56 max-md:min-h-11"
        maxLength={500}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <Button
        type="button"
        size="sm"
        className="max-md:min-h-11 pointer-coarse:min-h-11"
        loading={sending}
        disabled={reason.trim() === ''}
        onClick={() => void send()}
      >
        {t('undoSend')}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="max-md:min-h-11 pointer-coarse:min-h-11"
        onClick={() => setOpen(false)}
      >
        {t('undoCancel')}
      </Button>
      {error !== null && <ErrorText>{errorMessage(error)}</ErrorText>}
    </div>
  );
}

function Unlink({ linkId, code }: { linkId: string; code: string }) {
  const t = useTranslations('bank.matched');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function send() {
    setSending(true);
    setError(null);
    try {
      await client.bank.unlinkVoucher({ linkId });
      await queryClient.invalidateQueries();
    } catch (failure) {
      setError(failure);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <ConfirmDialog
        destructive
        disabled={sending}
        title={t('unlinkConfirmTitle')}
        description={t('unlinkConfirmDesc', { code })}
        confirm={t('unlinkConfirmBtn')}
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11 pointer-coarse:min-h-11"
            loading={sending}
            aria-label={t('unlinkFor', { code })}
          />
        }
        onConfirm={() => {
          if (!sending) void send();
        }}
      >
        {t('unlink')}
      </ConfirmDialog>
      {error !== null && <ErrorText>{errorMessage(error)}</ErrorText>}
    </div>
  );
}

export function BankMatchedPage() {
  const t = useTranslations('bank.matched');
  const say = useMatchText();
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const org = useQuery(orpc.org.get.queryOptions());
  const accounts = useQuery(orpc.accounts.list.queryOptions());
  const bankAccounts = (accounts.data ?? []).filter((a) => a.rootCode.startsWith('112') && a.code !== '112');
  const [account, setAccount] = useState('');
  const [month, setMonth] = useState(thisMonth);
  const entity = useChosenEntity();
  const valid = /^\d{4}-\d{2}$/.test(month);
  const matched = useQuery({
    ...orpc.bank.matched.queryOptions({ input: { ...(account ? { bankAccount: account } : {}), period: month, legalEntityId: entity.legalEntityId } }),
    enabled: entity.ready && valid,
  });
  const canUndo = org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member';
  const items = matched.data?.items ?? [];

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={t('subtitleInfo')}
        actions={
          <Link
            to="/$slug/bank"
            params={{ slug }}
            className="inline-flex items-center rounded-sm text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 pointer-coarse:min-h-11"
          >
            {t('back')}
          </Link>
        }
      />
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <label className="text-xs">
          <span className="text-subtle-foreground">{t('account')}</span>
          <NativeSelect aria-label={t('account')} className="mt-1 w-64 max-md:min-h-11" value={account} onChange={(e) => setAccount(e.target.value)}>
            <NativeSelectOption value="">{t('allAccounts')}</NativeSelectOption>
            {bankAccounts.map((a) => (
              <NativeSelectOption key={a.code} value={a.code}>{`${a.code} ${a.name}`}</NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        <label className="text-xs">
          <span className="text-subtle-foreground">{t('month')}</span>
          <DateInput kind="month" aria-label={t('month')} className="mt-1 w-44" inputClassName="max-md:min-h-11" value={month} onChange={setMonth} />
        </label>
      </div>
      {matched.data && !matched.isLoading && (
        <p className="sr-only" role="status" aria-live="polite" data-testid="bank-matched-live-status">
          {`${t('title')}: ${items.length}`}
        </p>
      )}
      {matched.isLoading ? (
        <div data-testid="bank-matched-skeleton">
          <TableSkeleton columns={8} rows={6} rowClassName="min-h-15 py-2" />
        </div>
      ) : matched.error && !matched.data ? (
        <div className="accounting-panel-reveal">
          <LoadError error={matched.error} refetch={matched.refetch} isFetching={matched.isFetching} />
        </div>
      ) : items.length === 0 ? (
        <div className="accounting-panel-reveal">
          <Empty title={t('empty')} hint={t('emptyHint')} />
        </div>
      ) : (
        <>
          <div className="accounting-table-region accounting-stacked-cv accounting-entry-reveal">
            <DataTable
              stacked
              numeric={[2]}
              head={[t('columns.date'), t('columns.description'), t('columns.amount'), t('columns.voucher'), t('columns.party'), t('columns.approvedBy'), t('columns.how'), t('columns.status')]}
            >
              {items.map((item) => {
                const reversed = item.reversal !== null;
                return (
                  <TableRow key={item.linkId ?? `${item.voucher.id}:${item.line.id}`} data-testid="matched-line">
                    <TableCell data-label={t('columns.date')} className="text-muted-foreground tabular-nums">{f.date(item.line.date)}</TableCell>
                    <TableCell className="text-foreground">{item.line.description}</TableCell>
                    <TableCell data-label={t('columns.amount')} className={NUM}>{f.money(item.line.amount.replace(/^-/, ''))}</TableCell>
                    <TableCell data-label={t('columns.voucher')} className="font-mono text-xs">{item.voucher.code}</TableCell>
                    <TableCell data-label={t('columns.party')}>{item.party?.name ?? ''}</TableCell>
                    <TableCell data-label={t('columns.approvedBy')} className="text-xs">
                      {item.approvedBy?.name ?? t('noApprover')}
                      {item.approvedAt ? <span className="block text-subtle-foreground">{f.date(item.approvedAt.slice(0, 10))}</span> : null}
                      {item.proposalId ? (
                        <Link
                          to="/$slug/inbox/$id"
                          params={{ slug, id: item.proposalId }}
                          className="flex w-fit items-center rounded-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 pointer-coarse:min-h-11"
                        >
                          {t('openProposal')}
                        </Link>
                      ) : null}
                    </TableCell>
                    <TableCell data-label={t('columns.how')} className="text-xs text-muted-foreground" data-testid="matched-how">
                      {item.linkId ? t('linkedHow') : say.matchedBy(item.matchedBy)}
                    </TableCell>
                    <TableCell className="text-xs">
                      {reversed ? (
                        <Badge variant="warning" className="accounting-status-badge">
                          {t('reversed')}
                        </Badge>
                      ) : (
                        <Badge variant="success" className="accounting-status-badge">
                          {t('posted')}
                        </Badge>
                      )}
                      {!reversed && canUndo ? (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          {item.linkId ? <Unlink linkId={item.linkId} code={item.voucher.code} /> : null}
                          <Undo item={item} slug={slug} />
                        </div>
                      ) : null}
                    </TableCell>
                  </TableRow>
                );
              })}
            </DataTable>
          </div>
          {matched.data?.more && (
            <Alert role="status" aria-live="polite" className="accounting-panel-reveal mt-4">
              <AlertDescription>{t('more')}</AlertDescription>
            </Alert>
          )}
        </>
      )}
    </PageCanvas>
  );
}
