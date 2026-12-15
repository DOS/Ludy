// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 10A (#2539 S10-1): link-only PDPL-safe payslip email notification panel + Ly delivery-readiness summary.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_PAYSLIP_EMAIL_NOTICE_KINDS,
  type HrPayslipDeliverySummaryResult,
  type HrPayslipEmailDeliveryView,
  type HrPayslipEmailNoticeKind,
  type HrPayslipEmailSendResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, Empty, ErrorText, TableSkeleton } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

function deliveryBadgeVariant(
  status: HrPayslipEmailDeliveryView['status'],
): 'default' | 'secondary' | 'outline' | 'destructive' | 'warning' {
  if (status === 'sent') return 'default';
  if (status === 'failed') return 'destructive';
  if (status === 'skipped_no_email') return 'warning';
  if (status === 'queued') return 'secondary';
  return 'outline';
}

export function PayslipDeliveryLyCard({ result }: { result: HrPayslipDeliverySummaryResult }) {
  const t = useTranslations('hrPayroll');
  return (
    <div
      className="space-y-1.5 rounded-md border bg-muted/30 p-3 text-xs"
      data-testid="hr-payslip-email-ly-card"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline" data-testid="hr-payslip-email-ly-badge">
          {t('payslipEmail.lyBadge')}
        </Badge>
        <span className="text-subtle-foreground" data-testid="hr-payslip-email-ly-state">
          {t(`payslipEmail.aiStates.${result.aiState}`)}
        </span>
      </div>
      <p className="text-foreground" data-testid="hr-payslip-email-ly-text">
        {result.summary || result.deterministicSummary}
      </p>
    </div>
  );
}

export function HrPayslipEmailPanel({ runId }: { runId: string }) {
  const t = useTranslations('hrPayroll');
  const f = useFormat();
  const { locale: activeLocale } = useLocaleSetting();
  const locale = activeLocale === 'en' ? 'en' : 'vi';
  const [noticeKind, setNoticeKind] = useState<HrPayslipEmailNoticeKind>('payslip');
  const [lastSend, setLastSend] = useState<HrPayslipEmailSendResult | null>(null);

  const listQ = useQuery({
    ...orpc.hr.payroll.payslips.emailList.queryOptions({ input: { runId } }),
    ...ONCE,
    gcTime: 0,
  });

  const sendMut = useMutation({
    mutationFn: (resendFailed: boolean) =>
      client.hr.payroll.payslips.emailSend({
        runId,
        noticeKind,
        resendFailed,
      }),
    onSuccess: async (res) => {
      setLastSend(res);
      await queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.payslips.key() });
      const closeHubKey = orpc.hr?.payroll?.closeHub?.key;
      if (typeof closeHubKey === 'function') {
        await queryClient.invalidateQueries({ queryKey: closeHubKey() });
      }
    },
  });

  const lySummaryMut = useMutation({
    mutationFn: () =>
      client.hr.payroll.payslips.emailDeliverySummary({
        runId,
        lang: locale,
        withAi: true,
      }),
  });

  const data = listQ.data;
  const rows = data?.rows ?? [];
  const summary = data?.summary;
  const failedCount = summary?.failed ?? 0;

  return (
    <Card className="mt-6 block space-y-4 p-4" data-testid="hr-payslip-email-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-medium text-foreground">{t('payslipEmail.title')}</h3>
          <p className="mt-1 text-xs text-subtle-foreground">{t('payslipEmail.hint')}</p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="hr-payslip-email-kind">{t('payslipEmail.noticeKindLabel')}</Label>
            <NativeSelect
              id="hr-payslip-email-kind"
              aria-label={t('payslipEmail.noticeKindLabel')}
              className="max-md:min-h-11 [&_select]:max-md:min-h-11"
              value={noticeKind}
              onChange={(ev) => setNoticeKind(ev.target.value as HrPayslipEmailNoticeKind)}
              data-testid="hr-payslip-email-kind"
            >
              {HR_PAYSLIP_EMAIL_NOTICE_KINDS.map((k) => (
                <NativeSelectOption key={k} value={k}>
                  {t(`payslipEmail.noticeKinds.${k}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <Button
            type="button"
            variant="outline"
            className={PHONE_TARGET}
            loading={lySummaryMut.isPending}
            onClick={() => lySummaryMut.mutate()}
            data-testid="hr-payslip-email-ly-btn"
          >
            {t('payslipEmail.askLyBtn')}
          </Button>

          <Button
            type="button"
            className={PHONE_TARGET}
            loading={sendMut.isPending && sendMut.variables === false}
            disabled={sendMut.isPending}
            onClick={() => sendMut.mutate(false)}
            data-testid="hr-payslip-email-send-btn"
          >
            {t('payslipEmail.sendBtn')}
          </Button>

          {failedCount > 0 && (
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              loading={sendMut.isPending && sendMut.variables === true}
              disabled={sendMut.isPending}
              onClick={() => sendMut.mutate(true)}
              data-testid="hr-payslip-email-resend-btn"
            >
              {t('payslipEmail.resendFailedBtn', { count: String(failedCount) })}
            </Button>
          )}
        </div>
      </div>

      {summary && (
        <div className="flex flex-wrap gap-2 text-xs" data-testid="hr-payslip-email-summary">
          <Badge variant="outline" data-testid="hr-payslip-email-count-ready">
            {t('payslipEmail.summary.readyToSend', { count: String(summary.readyToSend) })}
          </Badge>
          <Badge variant="secondary" data-testid="hr-payslip-email-count-queued">
            {t('payslipEmail.summary.queued', { count: String(summary.queued) })}
          </Badge>
          <Badge variant="default" data-testid="hr-payslip-email-count-sent">
            {t('payslipEmail.summary.sent', { count: String(summary.sent) })}
          </Badge>
          <Badge variant="destructive" data-testid="hr-payslip-email-count-failed">
            {t('payslipEmail.summary.failed', { count: String(summary.failed) })}
          </Badge>
          <Badge variant="warning" data-testid="hr-payslip-email-count-missing">
            {t('payslipEmail.summary.missingEmail', { count: String(summary.skippedNoEmail) })}
          </Badge>
        </div>
      )}

      {sendMut.error && <ErrorText>{errorMessage(sendMut.error)}</ErrorText>}
      {lySummaryMut.error && <ErrorText>{errorMessage(lySummaryMut.error)}</ErrorText>}

      {lastSend && (
        <p className="text-xs text-foreground" data-testid="hr-payslip-email-send-result">
          {t('payslipEmail.sendDone', {
            queued: String(lastSend.queuedCount),
            alreadySent: String(lastSend.skippedAlreadySentCount),
            inFlight: String(lastSend.skippedInFlightCount),
            failed: String(lastSend.skippedFailedCount),
            missingEmail: String(lastSend.skippedNoEmailCount),
            suppressed: String(lastSend.suppressedCount),
          })}
        </p>
      )}

      {lySummaryMut.data && <PayslipDeliveryLyCard result={lySummaryMut.data} />}

      {listQ.isPending ? (
        <TableSkeleton columns={5} rows={2} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : rows.length === 0 ? (
        <Empty title={t('payslipEmail.empty')} />
      ) : (
        <DataTable
          stacked
          head={[
            t('payslipEmail.colEmployee'),
            t('payslipEmail.colRecipient'),
            t('payslipEmail.colStatus'),
            t('payslipEmail.colTimestamps'),
            t('payslipEmail.colError'),
          ]}
        >
          {rows.map((r) => (
            <TableRow key={r.employeeId} data-testid="hr-payslip-email-row">
              <TableCell className="font-medium">{r.employeeName ?? '-'}</TableCell>
              <TableCell data-label={t('payslipEmail.colRecipient')} className="text-xs text-muted-foreground">
                {r.recipientHint ?? t('payslipEmail.missingEmailHint')}
              </TableCell>
              <TableCell data-label={t('payslipEmail.colStatus')}>
                <Badge variant={deliveryBadgeVariant(r.status)} data-testid="hr-payslip-email-row-status">
                  {t(`payslipEmail.status.${r.status}`)}
                </Badge>
              </TableCell>
              <TableCell data-label={t('payslipEmail.colTimestamps')} className="space-y-0.5 text-xs text-muted-foreground">
                {r.queuedAt && <p>{t('payslipEmail.queuedAtLabel', { at: f.dateTime(r.queuedAt) })}</p>}
                {r.sentAt && <p>{t('payslipEmail.sentAtLabel', { at: f.dateTime(r.sentAt) })}</p>}
                {r.failedAt && <p>{t('payslipEmail.failedAtLabel', { at: f.dateTime(r.failedAt) })}</p>}
              </TableCell>
              <TableCell data-label={t('payslipEmail.colError')} className="font-mono text-xs text-muted-foreground">
                {r.errorCode ?? '-'}
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}
    </Card>
  );
}
