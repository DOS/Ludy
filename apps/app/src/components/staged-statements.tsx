// SPDX-License-Identifier: AGPL-3.0-only
// Bank statements that arrived as files and wait for a member (#2142): forwarded to the org's inbound address or dropped in
// the Inbox. Nothing of them is stored until a member imports them, so a statement nobody sent in good faith costs nothing.
// The member decides with what the card shows (#2191): how the file came (an email proves nothing about its sender), the
// legal entity and the masked account number it is for, the period and totals, a warning for lines whose reference the
// books already hold with other figures, and the lines themselves, one click away, before Import.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { STAGED_STATEMENTS_LIMIT, type FileStatus, type StagedStatementCursor, type StagedStatementsPage } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { SkippedStatementRowsAlert } from './skipped-statement-rows-alert.tsx';
import { CardSkeleton, DataTable, ErrorText, Spinner } from './ui.tsx';

type Statement = NonNullable<FileStatus['statement']>;
type StagedStatementFile = FileStatus & { statement: Statement };

function isStagedStatementFile(file: FileStatus): file is StagedStatementFile {
  return file.status === 'staged' && file.statement !== null;
}

export function normalizeStagedStatementsPage(
  data: FileStatus[] | StagedStatementsPage | undefined,
): StagedStatementsPage | null {
  if (!data) return null;
  if (Array.isArray(data)) {
    const items = data.filter(isStagedStatementFile);
    return { items, nextCursor: null, totalCount: items.length };
  }
  return {
    items: data.items.filter(isStagedStatementFile),
    nextCursor: data.nextCursor,
    totalCount: data.totalCount,
  };
}

export function mergeStagedStatementPages(
  firstPage: readonly FileStatus[],
  extraItems: readonly FileStatus[],
): FileStatus[] {
  if (extraItems.length === 0) return [...firstPage];
  const seen = new Set(firstPage.map((file) => file.id));
  const merged = [...firstPage];
  for (const file of extraItems) {
    if (seen.has(file.id)) continue;
    seen.add(file.id);
    merged.push(file);
  }
  return merged;
}

// One staged statement's lines, asked for when the member opens them.
export function StatementLines({ fileId, shownConflicts, shownFeed }: { fileId: string; shownConflicts: number; shownFeed: Statement['feed'] }) {
  const t = useTranslations('inbox.staged');
  const f = useFormat();
  const lines = useQuery(orpc.bank.statementLines.queryOptions({ input: { fileId } }));
  if (lines.isPending) return <Spinner />;
  if (lines.isError) return <ErrorText>{errorMessage(lines.error)}</ErrorText>;
  const { lines: rows, total, conflicts, feed } = lines.data;
  const nextFeed = feed && feed.leftOut > 0 ? feed : null;
  const prevFeed = shownFeed && shownFeed.leftOut > 0 ? shownFeed : null;
  const feedChanged = nextFeed !== null && (prevFeed === null || prevFeed.from !== nextFeed.from || prevFeed.leftOut !== nextFeed.leftOut);
  const feedLifted = !feedChanged && nextFeed === null && prevFeed !== null;
  return (
    <div className="mt-3 space-y-2" data-testid="staged-statement-lines">
      {/* The lines are checked against the books as they are now: a conflict the card's own count did not know of is said here. */}
      {conflicts > shownConflicts && (
        <Alert className="border-warning/30 bg-warning/10 text-warning" role="note" data-testid="staged-new-conflicts">
          <AlertDescription className="text-warning">{t('conflictsNow', { count: conflicts })}</AlertDescription>
        </Alert>
      )}
      {feedChanged && nextFeed && (
        <Alert className="border-warning/30 bg-warning/10 text-warning" role="note" data-testid="staged-live-feed-skipped">
          <AlertDescription className="text-warning">{t('feedSkipped', { count: nextFeed.leftOut, from: f.date(nextFeed.from) })}</AlertDescription>
        </Alert>
      )}
      {feedLifted && prevFeed && (
        <Alert className="border-warning/30 bg-warning/10 text-warning" role="status" data-testid="staged-live-feed-lifted">
          <AlertDescription className="text-warning">{t('feedLifted', { count: prevFeed.leftOut, from: f.date(prevFeed.from) })}</AlertDescription>
        </Alert>
      )}
      {total > rows.length && <p className="text-xs text-subtle-foreground">{t('linesTruncated', { shown: rows.length, total })}</p>}
      {/* Not `stacked` (#6225): a statement waiting to be imported can hold hundreds of rows (the bank screen keeps its import preview a table for the same reason), and as cards they would be a very long scroll on a phone. */}
      <DataTable numeric={[4]} head={[t('colRow'), t('colDate'), t('colReference'), t('colDescription'), t('colAmount')]}>
        {rows.map((row) => (
          <TableRow key={row.rowNo}>
            <TableCell className="text-muted-foreground tabular-nums">{row.rowNo}</TableCell>
            <TableCell className="tabular-nums">{row.date ? f.date(row.date) : ''}</TableCell>
            <TableCell className="font-mono text-xs">{row.reference ?? ''}</TableCell>
            <TableCell className="text-foreground">
              {row.description}
              {row.status && row.status !== 'new' && (
                <p className="mt-1">
                  <Badge variant={row.status === 'duplicate' ? 'secondary' : 'warning'}>{t(`lineStatus.${row.status}`)}</Badge>
                </p>
              )}
              {row.clash && <p className="mt-1 text-xs text-subtle-foreground">{t('clash', { date: f.date(row.clash.date), amount: f.money(row.clash.amount) })}</p>}
            </TableCell>
            <TableCell className="text-right tabular-nums">{row.amount ? f.money(row.amount) : ''}</TableCell>
          </TableRow>
        ))}
      </DataTable>
    </div>
  );
}

// Who brought the file and how: an email carries no proof of its sender, an upload names the member.
function Source({ file, statement }: { file: FileStatus; statement: Statement }) {
  const t = useTranslations('inbox.staged');
  const f = useFormat();
  const when = f.dateTime(file.createdAt);
  // The sender is the address the mail said it came from, which nothing proves: the card says so with it.
  if (statement.origin.channel === 'email') return <>{statement.origin.from === null ? t('sourceEmail', { when }) : t('sourceEmailFrom', { from: statement.origin.from, when })}</>;
  const by = statement.origin.by;
  return <>{by === null ? t('sourceUploadUnknown', { when }) : t('sourceUpload', { name: by, when })}</>;
}

function cursorKey(cursor: StagedStatementCursor | null): string | null {
  return cursor ? `${cursor.createdAt}\0${cursor.id}` : null;
}

export function StagedStatements({ canDecide, refetchMs }: { canDecide: boolean; refetchMs: number | false }) {
  const t = useTranslations('inbox.staged');
  const tBank = useTranslations('bank');
  const f = useFormat();
  const statusId = useId();
  const statusRef = useRef<HTMLParagraphElement | null>(null);
  // The statement whose lines are open (one at a time keeps the page short).
  const [open, setOpen] = useState<string | null>(null);
  const [extra, setExtra] = useState<{
    baseCursorKey: string;
    items: FileStatus[];
    nextCursor: StagedStatementCursor | null;
    totalCount: number;
    fetchedAt: number;
  } | null>(null);
  const loadEpochRef = useRef(0);
  const lastFirstPageCursorKeyRef = useRef<string | null>(null);
  // Snapshot skippedRowCount when Confirm starts so concurrent SSE refetches cannot clear it before the toast fires.
  const skippedOnConfirm = useRef(new Map<string, number>());
  // Asked apart from the recent files, which show only the newest: a statement waits however many files came since.
  const listed = useQuery({
    ...orpc.files.staged.queryOptions({ input: { limit: STAGED_STATEMENTS_LIMIT } }),
    refetchInterval: refetchMs,
  });
  const firstPage = normalizeStagedStatementsPage(listed.data);
  const firstPageCursorKey = cursorKey(firstPage?.nextCursor ?? null);
  const activeExtra =
    extra && firstPageCursorKey !== null && extra.baseCursorKey === firstPageCursorKey ? extra : null;
  const staged = mergeStagedStatementPages(firstPage?.items ?? [], activeExtra?.items ?? []).filter(isStagedStatementFile);
  const activeNextCursor = activeExtra ? activeExtra.nextCursor : (firstPage?.nextCursor ?? null);
  const totalCount =
    activeExtra && activeExtra.fetchedAt >= listed.dataUpdatedAt
      ? activeExtra.totalCount
      : (firstPage?.totalCount ?? staged.length);
  const hasMore = activeNextCursor !== null;
  const remaining = Math.max(0, totalCount - staged.length);
  const loadedExtra = activeExtra !== null && activeExtra.items.length > 0;

  const dropExtraItem = (fileId: string) => {
    loadEpochRef.current += 1;
    setExtra((prev) => {
      if (!prev) return null;
      const nextItems = prev.items.filter((file) => file.id !== fileId);
      if (nextItems.length === 0 && prev.nextCursor === null) return null;
      return {
        ...prev,
        items: nextItems,
        totalCount: Math.max(nextItems.length, prev.totalCount - 1),
        fetchedAt: Date.now(),
      };
    });
  };
  const settle = () => void queryClient.invalidateQueries();
  const loadMore = useMutation({
    mutationFn: (vars: { cursor: StagedStatementCursor; baseCursorKey: string; epoch: number }) =>
      client.files.staged({ cursor: vars.cursor, limit: STAGED_STATEMENTS_LIMIT }),
    onSuccess: (raw, vars) => {
      if (loadEpochRef.current !== vars.epoch) return;
      const page = normalizeStagedStatementsPage(raw);
      if (!page) return;
      setExtra((prev) => {
        const baseItems = prev?.items ?? [];
        const seen = new Set(baseItems.map((file) => file.id));
        return {
          baseCursorKey: prev?.baseCursorKey ?? vars.baseCursorKey,
          items: [...baseItems, ...page.items.filter((file) => !seen.has(file.id))],
          nextCursor: page.nextCursor,
          totalCount: page.totalCount,
          fetchedAt: Date.now(),
        };
      });
      if (!page.nextCursor) {
        queueMicrotask(() => statusRef.current?.focus());
      }
    },
  });
  const resetLoadMore = loadMore.reset;
  const loadMoreIsError = loadMore.isError;
  useEffect(() => {
    const prevCursorKey = lastFirstPageCursorKeyRef.current;
    lastFirstPageCursorKeyRef.current = firstPageCursorKey;
    const cursorChanged = prevCursorKey !== null && prevCursorKey !== firstPageCursorKey;
    const staleExtra =
      extra !== null && (firstPageCursorKey === null || extra.baseCursorKey !== firstPageCursorKey);
    const staleError = loadMoreIsError && (firstPageCursorKey === null || cursorChanged);
    if (staleExtra || staleError || cursorChanged) {
      loadEpochRef.current += 1;
    }
    if (staleExtra || staleError) {
      setExtra(null);
      resetLoadMore();
    }
  }, [firstPageCursorKey, extra, loadMoreIsError, resetLoadMore]);
  const confirm = useMutation(
    orpc.bank.statementConfirm.mutationOptions({
      onSuccess: (result, variables) => {
        const skippedCount = skippedOnConfirm.current.get(variables.fileId) ?? 0;
        skippedOnConfirm.current.delete(variables.fileId);
        dropExtraItem(variables.fileId);
        settle();
        const count = result.counts.new + result.counts.ambiguous + result.counts.conflict;
        const base =
          result.feed && result.feed.leftOut > 0
            ? t('importedWithFeed', { count, feedSkipped: result.feed.leftOut, from: f.date(result.feed.from) })
            : t('imported', { count });
        toast(skippedCount > 0 ? `${base}${tBank('skippedToastSuffix', { count: skippedCount })}` : base, 'success');
      },
      onError: (error, variables) => {
        skippedOnConfirm.current.delete(variables.fileId);
        settle();
        toast(errorMessage(error), 'error');
      },
    }),
  );
  const reject = useMutation(
    orpc.bank.statementReject.mutationOptions({
      onSuccess: (_result, variables) => {
        dropExtraItem(variables.fileId);
        settle();
        toast(t('skipped'), 'success');
      },
      onError: (error) => {
        settle();
        toast(errorMessage(error), 'error');
      },
    }),
  );
  // The file is read again, against the books as they are now (a re-read stages it afresh, with its conflicts counted anew).
  const reread = useMutation(
    orpc.files.reextract.mutationOptions({
      onSuccess: (_result, variables) => {
        dropExtraItem(variables.fileId);
        settle();
      },
      onError: (error) => {
        settle();
        toast(errorMessage(error), 'error');
      },
    }),
  );
  // A failed list must not look like no statement waiting, and a list on its way shows the shape of a card.
  if (listed.isError) return <ErrorText>{errorMessage(listed.error)}</ErrorText>;
  if (listed.isPending) return <CardSkeleton className="mt-6" />;
  if (staged.length === 0) return null;
  const busy = confirm.isPending || reject.isPending;
  const showPagingStatus = hasMore || loadedExtra || totalCount > staged.length;
  const statusText =
    totalCount > staged.length
      ? t('waitingCount', { shown: staged.length, total: totalCount, remaining })
      : hasMore
        ? t('waitingMore', { shown: staged.length })
        : t('waitingAll', { shown: staged.length });
  return (
    <section className="mt-6" aria-labelledby="staged-statements" data-testid="staged-statements">
      <h2 id="staged-statements" className="text-sm font-semibold">
        {t('title')}
      </h2>
      <p className="mt-1 text-xs text-subtle-foreground">{t('hint')}</p>
      {showPagingStatus && (
        <p id={statusId} ref={statusRef} tabIndex={-1} className="mt-1 text-xs text-muted-foreground tabular-nums outline-none" role="status" data-testid="staged-statements-status">
          {statusText}
        </p>
      )}
      <ul className="mt-3 space-y-2">
        {staged.map((file) => {
          const shown = open === file.id;
          return (
            <li key={file.id}>
              <Card className="block p-4 text-sm" data-testid="staged-statement">
                <p className="font-medium text-foreground break-words">{file.filename}</p>
                {(file.statement.bankCode !== undefined ||
                  file.statement.balanceVerified === true ||
                  (file.statement.balanceMismatchCount ?? 0) > 0) && (
                  <div
                    className="mt-2 flex flex-wrap items-center gap-2"
                    role={(file.statement.balanceMismatchCount ?? 0) > 0 ? 'alert' : 'status'}
                    data-testid="staged-statement-verification"
                  >
                    {file.statement.bankCode && (
                      <Badge variant="outline" className="h-auto max-w-full whitespace-normal text-left leading-snug" data-testid="staged-bank-badge">
                        {tBank('pdfBankDetected', { bank: tBank(`pdfBankNames.${file.statement.bankCode}`) })}
                      </Badge>
                    )}
                    {file.statement.balanceVerified === true && (file.statement.balanceMismatchCount ?? 0) === 0 && (
                      <Badge variant="success" className="h-auto max-w-full whitespace-normal text-left leading-snug" data-testid="staged-balance-verification-badge">
                        {tBank('balanceVerifiedBadge')}
                      </Badge>
                    )}
                    {(file.statement.balanceMismatchCount ?? 0) > 0 && (
                      <Badge variant="warning" className="h-auto max-w-full whitespace-normal text-left leading-snug" data-testid="staged-balance-verification-badge">
                        {tBank('balanceMismatchBadge')}
                      </Badge>
                    )}
                  </div>
                )}
                <dl className="mt-2 grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <dt className="text-subtle-foreground">{t('source')}</dt>
                    <dd className="text-foreground">
                      <Source file={file} statement={file.statement} />
                    </dd>
                  </div>
                  <div>
                    <dt className="text-subtle-foreground">{t('entity')}</dt>
                    <dd className="text-foreground">{file.statement.entity?.name ?? t('noEntity')}</dd>
                  </div>
                  <div>
                    <dt className="text-subtle-foreground">{t('account')}</dt>
                    <dd className="font-mono text-foreground">{file.statement.bankAccount}</dd>
                  </div>
                  {file.statement.accountMask && (
                    <div>
                      <dt className="text-subtle-foreground">{t('accountNumber')}</dt>
                      <dd className="font-mono text-foreground" data-testid="staged-account-mask">
                        {file.statement.accountMask}
                      </dd>
                    </div>
                  )}
                  <div>
                    <dt className="text-subtle-foreground">{t('period')}</dt>
                    <dd className="text-foreground">{file.statement.from && file.statement.to ? t('range', { from: f.date(file.statement.from), to: f.date(file.statement.to) }) : t('noPeriod')}</dd>
                  </div>
                  <div>
                    <dt className="text-subtle-foreground">{t('lines')}</dt>
                    <dd className="text-foreground tabular-nums">
                      {file.statement.feed && file.statement.feed.leftOut > 0
                        ? t('linesValueWithFeed', {
                            lines: f.number(file.statement.lines),
                            news: f.number(file.statement.newLines),
                            duplicates: f.number(file.statement.duplicateLines),
                            feedSkipped: f.number(file.statement.feed.leftOut),
                          })
                        : t('linesValue', {
                            lines: f.number(file.statement.lines),
                            news: f.number(file.statement.newLines),
                            duplicates: f.number(file.statement.duplicateLines),
                          })}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-subtle-foreground">{t('totals')}</dt>
                    <dd className="text-foreground tabular-nums">{t('totalsValue', { moneyIn: f.money(file.statement.totalIn), moneyOut: f.money(file.statement.totalOut) })}</dd>
                  </div>
                </dl>
                {(file.statement.balanceMismatchCount ?? 0) > 0 && (
                  <Alert className="mt-3 border-warning/30 bg-warning/10 text-warning" role="alert" data-testid="staged-balance-mismatch">
                    <AlertDescription className="text-warning">
                      {tBank('balanceMismatchDetail', { count: file.statement.balanceMismatchCount ?? 0 })}
                    </AlertDescription>
                  </Alert>
                )}
                {file.statement.feed && file.statement.feed.leftOut > 0 && (
                  <Alert className="mt-3 border-warning/30 bg-warning/10 text-warning" role="note" data-testid="staged-feed-skipped">
                    <AlertDescription className="text-warning">{t('feedSkipped', { count: file.statement.feed.leftOut, from: f.date(file.statement.feed.from) })}</AlertDescription>
                  </Alert>
                )}
                {file.statement.conflictLines > 0 && (
                  <Alert className="mt-3 border-warning/30 bg-warning/10 text-warning" role="note" data-testid="staged-conflicts">
                    <AlertDescription className="text-warning">{t('conflicts', { count: file.statement.conflictLines })}</AlertDescription>
                  </Alert>
                )}
                {file.statement.skippedRowCount > 0 && (
                  <SkippedStatementRowsAlert
                    className="mt-3"
                    rows={file.statement.skippedRows}
                    count={file.statement.skippedRowCount}
                    testId="staged-skipped-rows"
                  />
                )}
                {/* Only those who may decide may read the lines (the query is theirs). */}
                {canDecide && (
                  <div className="mt-3">
                    <Button size="sm" variant="ghost" aria-expanded={shown} onClick={() => setOpen(shown ? null : file.id)}>
                      {shown ? t('hideLines') : t('showLines', { lines: file.statement.lines })}
                    </Button>
                    {shown && <StatementLines fileId={file.id} shownConflicts={file.statement.conflictLines} shownFeed={file.statement.feed} />}
                  </div>
                )}
                {canDecide ? (
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        skippedOnConfirm.current.set(file.id, file.statement.skippedRowCount);
                        confirm.mutate({ fileId: file.id, idempotencyKey: crypto.randomUUID() });
                      }}
                    >
                      {t('import')}
                    </Button>
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => reject.mutate({ fileId: file.id, idempotencyKey: crypto.randomUUID() })}>
                      {t('skip')}
                    </Button>
                    {file.canReextract && (
                      <Button size="sm" variant="ghost" disabled={busy || reread.isPending} onClick={() => reread.mutate({ fileId: file.id, idempotencyKey: crypto.randomUUID() })}>
                        {t('reread')}
                      </Button>
                    )}
                  </div>
                ) : (
                  <p className="mt-3 text-xs text-subtle-foreground">{t('needsMember')}</p>
                )}
              </Card>
            </li>
          );
        })}
      </ul>
      {loadMore.isError && (
        <div className="mt-3" data-testid="staged-statements-load-error">
          <ErrorText>{errorMessage(loadMore.error)}</ErrorText>
        </div>
      )}
      {hasMore && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            loading={loadMore.isPending}
            disabled={busy}
            aria-describedby={showPagingStatus ? statusId : undefined}
            data-testid="staged-statements-load-more"
            onClick={() => {
              const baseCursorKey = activeExtra?.baseCursorKey ?? firstPageCursorKey;
              if (!activeNextCursor || baseCursorKey === null) return;
              loadMore.mutate({ cursor: activeNextCursor, baseCursorKey, epoch: loadEpochRef.current });
            }}
          >
            {remaining > 0 ? t('loadOlder', { remaining }) : t('loadOlderMore')}
          </Button>
        </div>
      )}
    </section>
  );
}
