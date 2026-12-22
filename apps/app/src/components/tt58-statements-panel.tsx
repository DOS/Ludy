// SPDX-License-Identifier: AGPL-3.0-only
// Circular 58/2026/TT-BTC micro-enterprise financial statements panel (issue #8906, TT58-2; parent #8461).
// Renders Draft/Preview watermarked B01-DNSN & B02-DNSN tables (for cit_method = 'income') with 1-click streaming
// .xlsx download, or an explicit exemption card (for cit_method = 'percentage'). Zero AI / Ly chat copy.
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type {
  Tt58StatementLine,
  Tt58StatementsView,
  Tt58UnmappedAccount,
} from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage } from '../lib/api.ts';
import { saveBase64File } from '../lib/save-file.ts';
import { DataTable, ErrorText, MoneyText, TOTAL_RULE } from './ui.tsx';

const NUM = 'text-right font-mono tabular-nums';

function UnmappedList({
  title,
  accounts,
}: {
  title: string;
  accounts: readonly Tt58UnmappedAccount[];
}) {
  const f = useFormat();
  if (accounts.length === 0) return null;
  return (
    <Alert className="border-warning/30 bg-warning/10 text-warning" role="note" data-testid="tt58-unmapped-alert">
      <p className="font-medium">{title}</p>
      <ul className="mt-1 space-y-0.5 text-sm">
        {accounts.map((u, index) => (
          <li key={`${index}-${u.accountCode}`}>
            <span className="font-mono">{u.accountCode}</span>{' '}
            {[u.accountName, u.partyName].filter(Boolean).join(', ')}:{' '}
            <MoneyText>{f.money(u.amount, 'VND')}</MoneyText>
          </li>
        ))}
      </ul>
    </Alert>
  );
}

function DnsnTable({
  title,
  currentHead,
  priorHead,
  lines,
  unmappedAccounts,
  priorUnmappedCount,
  priorUnmappedMessage,
  testId,
}: {
  title: string;
  currentHead: string;
  priorHead: string | null;
  lines: readonly Tt58StatementLine[];
  unmappedAccounts: readonly Tt58UnmappedAccount[];
  priorUnmappedCount: number;
  priorUnmappedMessage: string;
  testId: string;
}) {
  const t = useTranslations('tt58Statements');
  const f = useFormat();
  const hasPrior = priorHead !== null;
  const headers = hasPrior
    ? [t('columns.item'), t('columns.lineCode'), currentHead, priorHead]
    : [t('columns.item'), t('columns.lineCode'), currentHead];
  const numericCols = hasPrior ? [2, 3] : [2];

  return (
    <section className="space-y-3" data-testid={testId}>
      <h2 className="text-base font-semibold text-foreground">{title}</h2>
      {priorUnmappedCount > 0 && (
        <Alert className="border-warning/30 bg-warning/10 text-warning" role="status">
          {priorUnmappedMessage}
        </Alert>
      )}
      <UnmappedList title={t('unmappedTitle', { count: String(unmappedAccounts.length) })} accounts={unmappedAccounts} />
      <DataTable stickyFirstCol numeric={numericCols} head={headers}>
        {lines.map((line) => (
          <TableRow key={line.code} className={line.total ? `font-medium ${TOTAL_RULE}` : ''}>
            <TableCell className="text-foreground">{line.label}</TableCell>
            <TableCell className="font-mono text-xs text-muted-foreground">{line.code}</TableCell>
            <TableCell className={NUM}>
              <MoneyText>{f.money(line.amount, 'VND')}</MoneyText>
            </TableCell>
            {hasPrior && (
              <TableCell className={NUM}>
                <MoneyText>{f.money(line.priorAmount ?? '0', 'VND')}</MoneyText>
              </TableCell>
            )}
          </TableRow>
        ))}
      </DataTable>
    </section>
  );
}

export function Tt58StatementsPanel({
  data,
  legalEntityId,
}: {
  data: Tt58StatementsView;
  legalEntityId?: string | undefined;
}) {
  const t = useTranslations('tt58Statements');
  const f = useFormat();

  const exportXlsx = useMutation({
    mutationFn: async () => {
      const res = await client.tt58.exportStatementsXlsx({
        year: data.year,
        ...(legalEntityId ? { legalEntityId } : {}),
      });
      saveBase64File({
        filename: res.filename,
        mimeType: res.mimeType,
        contentBase64: res.xlsxBase64,
      });
      return res;
    },
  });

  return (
    <div className="space-y-6" data-testid="tt58-statements-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <Alert
          className="max-w-3xl flex-1 border-warning/30 bg-warning/10 text-warning"
          role="note"
          data-testid="tt58-draft-watermark"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="border-warning/40 text-warning">
              {t('draftBadge')}
            </Badge>
            {data.group !== null && (
              <Badge variant="secondary">{t('groupBadge', { group: String(data.group) })}</Badge>
            )}
          </div>
          <p className="mt-1.5 text-sm">{t('draftBanner')}</p>
        </Alert>
        {!data.exempt && data.b01 && data.b02 && (
          <Button
            className="min-h-11"
            loading={exportXlsx.isPending}
            variant="outline"
            data-testid="tt58-export-xlsx"
            onClick={() => exportXlsx.mutate()}
          >
            {t('exportXlsx')}
          </Button>
        )}
      </div>

      {exportXlsx.error && <ErrorText>{errorMessage(exportXlsx.error)}</ErrorText>}

      {data.exempt ? (
        <Card className="space-y-2 border-border bg-card p-5" data-testid="tt58-statements-exempt">
          <h2 className="text-base font-semibold text-foreground">{t('exemptTitle')}</h2>
          <p className="text-sm text-subtle-foreground">
            {t('exemptBody', {
              year: String(data.year),
              group: String(data.group ?? 3),
            })}
          </p>
          <p className="text-xs text-muted-foreground">{t('exemptNote')}</p>
        </Card>
      ) : (
        data.b01 &&
        data.b02 && (
          <>
            {data.b01.balanced ? (
              <Alert
                className="border-success/30 bg-success/10 text-success"
                role="status"
                data-testid="tt58-b01-balanced"
              >
                {t('b01Balanced', {
                  assets: f.money(data.b01.totalAssets, 'VND'),
                  sources: f.money(data.b01.totalSources, 'VND'),
                })}
              </Alert>
            ) : (
              <Alert
                className="border-warning/30 bg-warning/10 text-warning"
                role="status"
                data-testid="tt58-b01-unbalanced"
              >
                {t('b01Unbalanced', {
                  assets: f.money(data.b01.totalAssets, 'VND'),
                  sources: f.money(data.b01.totalSources, 'VND'),
                })}
              </Alert>
            )}

            {data.b01.priorBalanced === false && data.b01.priorAsOf && (
              <Alert className="border-warning/30 bg-warning/10 text-warning" role="status">
                {t('b01PriorUnbalanced', { date: f.date(data.b01.priorAsOf) })}
              </Alert>
            )}

            <DnsnTable
              testId="tt58-b01-table"
              title={t('b01Title', { date: f.date(data.b01.asOf) })}
              currentHead={t('columns.endOfYear', { date: f.date(data.b01.asOf) })}
              priorHead={
                data.b01.priorAsOf ? t('columns.startOfYear', { date: f.date(data.b01.priorAsOf) }) : null
              }
              lines={data.b01.lines}
              unmappedAccounts={data.b01.unmappedAccounts}
              priorUnmappedCount={data.b01.priorUnmappedCount}
              priorUnmappedMessage={t('priorUnmapped', { count: String(data.b01.priorUnmappedCount) })}
            />

            <DnsnTable
              testId="tt58-b02-table"
              title={t('b02Title', { from: f.date(data.b02.from), to: f.date(data.b02.to) })}
              currentHead={t('columns.thisYear', { year: String(data.year) })}
              priorHead={
                data.b02.priorFrom && data.b02.priorTo
                  ? t('columns.priorYear', { year: String(data.year - 1) })
                  : null
              }
              lines={data.b02.lines}
              unmappedAccounts={data.b02.unmappedAccounts}
              priorUnmappedCount={data.b02.priorUnmappedCount}
              priorUnmappedMessage={t('priorUnmapped', { count: String(data.b02.priorUnmappedCount) })}
            />
          </>
        )
      )}
    </div>
  );
}
