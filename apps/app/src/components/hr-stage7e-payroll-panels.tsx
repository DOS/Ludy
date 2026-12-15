// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7E (#5382): Internal payslip publishing + dispute resolution and policy/handbook read-receipt panels for /hr/payroll.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  HrPayslipChatNotifyResult,
  HrPayslipPublishResult,
  HrPayslipReceiptStatus,
  HrPayslipReceiptView,
  HrPolicyAckStatus,
  HrPolicyAcknowledgementView,
  HrPolicyPublishResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, Empty, ErrorText, Notice, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PUBLISHED_PAY_RUN_STATUSES = new Set(['approved', 'paid', 'closed']);

function receiptBadgeVariant(status: HrPayslipReceiptStatus): 'default' | 'secondary' | 'outline' | 'destructive' | 'warning' {
  if (status === 'confirmed') return 'default';
  if (status === 'disputed') return 'destructive';
  if (status === 'viewed') return 'secondary';
  return 'outline';
}

function policyBadgeVariant(status: HrPolicyAckStatus): 'default' | 'secondary' {
  return status === 'acknowledged' ? 'default' : 'secondary';
}

export function HrPayslipPublishPanel({
  runId,
  runStatus = 'approved',
  canManage = true,
}: {
  runId: string;
  runStatus?: string;
  canManage?: boolean;
}) {
  const t = useTranslations('hrPayroll');
  const f = useFormat();
  const [resolutionNotes, setResolutionNotes] = useState<Record<string, string>>({});
  const [lastPublish, setLastPublish] = useState<HrPayslipPublishResult | null>(null);
  const [lastChatNotify, setLastChatNotify] = useState<HrPayslipChatNotifyResult | null>(null);
  const canNotifyChat = PUBLISHED_PAY_RUN_STATUSES.has(runStatus);

  const receiptsQ = useQuery({
    ...orpc.hr.payroll.payslips.receipts.queryOptions({ input: { runId } }),
    ...ONCE,
    gcTime: 0,
  });

  const chatStatusQ = useQuery({
    ...orpc.hr.payroll.payslips.chatStatus.queryOptions({ input: { runId } }),
    ...ONCE,
    gcTime: 0,
    enabled: canManage,
  });

  const invalidateCloseHub = async () => {
    const closeHubKey = orpc.hr?.payroll?.closeHub?.key;
    if (typeof closeHubKey === 'function') {
      await queryClient.invalidateQueries({ queryKey: closeHubKey() });
    }
  };

  const publishMut = useMutation({
    mutationFn: () => client.hr.payroll.payslips.publish({ runId }),
    onSuccess: async (res) => {
      setLastPublish(res);
      await queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.payslips.key() });
      await invalidateCloseHub();
    },
  });

  const chatNotifyMut = useMutation({
    mutationFn: () => client.hr.payroll.payslips.chatNotify({ runId }),
    onSuccess: async (res) => {
      setLastChatNotify(res);
      await queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.payslips.key() });
    },
  });

  const resolveMut = useMutation({
    mutationFn: ({ receiptId, resolutionNote }: { receiptId: string; resolutionNote: string }) =>
      client.hr.payroll.payslips.resolveDispute({ receiptId, resolutionNote }),
    onSuccess: async (_res, vars) => {
      setResolutionNotes((cur) => ({ ...cur, [vars.receiptId]: '' }));
      await queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.payslips.key() });
      await invalidateCloseHub();
    },
  });

  const receipts: readonly HrPayslipReceiptView[] = receiptsQ.data ?? [];

  return (
    <Card className="mt-6 block space-y-4 p-4" data-testid="hr-payslips-publish-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-medium text-foreground">{t('stage7e.publishTitle')}</h3>
          <p className="mt-1 text-xs text-subtle-foreground">{t('stage7e.publishHint')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            className={PHONE_TARGET}
            loading={publishMut.isPending}
            onClick={() => publishMut.mutate()}
            data-testid="hr-payslips-publish-btn"
          >
            {t('stage7e.publishBtn')}
          </Button>
          {canManage && (
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              loading={chatNotifyMut.isPending}
              disabled={!canNotifyChat || chatNotifyMut.isPending}
              onClick={() => chatNotifyMut.mutate()}
              data-testid="hr-payslips-chat-notify-btn"
            >
              {t('stage7e.chatNotifyBtn')}
            </Button>
          )}
        </div>
      </div>

      {canManage && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="hr-payslips-chat-notify-meta">
          <Badge variant="outline" data-testid="hr-payslips-chat-pdpl-badge">
            {t('stage7e.chatNotifyPdplBadge')}
          </Badge>
          {chatStatusQ.data && (
            <Badge variant="secondary" data-testid="hr-payslips-chat-ready-badge">
              {t('stage7e.chatNotifyReadyBadge', {
                optedIn: String(chatStatusQ.data.optedInCount),
                eligible: String(chatStatusQ.data.eligibleEmployeesCount),
                notified: String(chatStatusQ.data.notifiedCount),
              })}
            </Badge>
          )}
          <span>{t('stage7e.chatNotifyPdplNote')}</span>
        </div>
      )}

      {publishMut.error && <ErrorText>{errorMessage(publishMut.error)}</ErrorText>}
      {chatNotifyMut.error && <ErrorText>{errorMessage(chatNotifyMut.error)}</ErrorText>}
      {resolveMut.error && <ErrorText>{errorMessage(resolveMut.error)}</ErrorText>}
      {lastPublish && (
        <p className="text-xs text-foreground" data-testid="hr-payslips-publish-summary">
          {t('stage7e.publishDone', {
            published: String(lastPublish.publishedCount),
            existing: String(lastPublish.alreadyPublishedCount),
          })}
        </p>
      )}
      {lastChatNotify && (
        <div data-testid="hr-payslips-chat-notify-result">
          <Notice>
            {lastChatNotify.enabledTelegramChannelsCount === 0
              ? t('stage7e.chatNotifyNoChannel')
              : t('stage7e.chatNotifyDone', {
                  queued: String(lastChatNotify.queuedCount),
                  deduped: String(lastChatNotify.deduplicatedCount),
                  skipped: String(lastChatNotify.skippedNoOptInCount),
                })}
          </Notice>
        </div>
      )}

      {receiptsQ.isPending ? (
        <TableSkeleton columns={4} rows={2} />
      ) : receiptsQ.error ? (
        <ErrorText>{errorMessage(receiptsQ.error)}</ErrorText>
      ) : receipts.length === 0 ? (
        <Empty title={t('stage7e.emptyReceipts')} />
      ) : (
        <DataTable
          stacked
          head={[t('stage7e.colEmployee'), t('stage7e.colStatus'), t('stage7e.colTimestamps'), t('stage7e.colNotes')]}
        >
          {receipts.map((r) => {
            const noteVal = resolutionNotes[r.id] ?? '';
            return (
              <TableRow key={r.id} data-testid="hr-payslip-receipt-row">
                <TableCell className="font-medium">{r.employeeName ?? '-'}</TableCell>
                <TableCell data-label={t('stage7e.colStatus')}>
                  <Badge variant={receiptBadgeVariant(r.status)} data-testid="hr-payslip-receipt-status">
                    {t(`stage7e.receiptStatus.${r.status}`)}
                  </Badge>
                </TableCell>
                <TableCell data-label={t('stage7e.colTimestamps')} className="space-y-0.5 text-xs text-muted-foreground">
                  <p>{t('stage7e.publishedAtLabel', { at: f.dateTime(r.publishedAt) })}</p>
                  {r.viewedAt && <p>{t('stage7e.viewedAtLabel', { at: f.dateTime(r.viewedAt) })}</p>}
                  {r.confirmedAt && <p>{t('stage7e.confirmedAtLabel', { at: f.dateTime(r.confirmedAt) })}</p>}
                  {r.disputedAt && <p>{t('stage7e.disputedAtLabel', { at: f.dateTime(r.disputedAt) })}</p>}
                  {r.resolvedAt && <p>{t('stage7e.resolvedAtLabel', { at: f.dateTime(r.resolvedAt) })}</p>}
                </TableCell>
                <TableCell data-label={t('stage7e.colNotes')} className="space-y-2 text-xs">
                  {r.disputeReason && (
                    <p className="text-foreground" data-testid="hr-payslip-receipt-dispute">
                      {t('stage7e.disputeReasonPrefix', { reason: r.disputeReason })}
                    </p>
                  )}
                  {r.resolutionNote && (
                    <p className="text-muted-foreground" data-testid="hr-payslip-receipt-resolution">
                      {t('stage7e.resolutionNotePrefix', { note: r.resolutionNote })}
                    </p>
                  )}
                  {r.status === 'disputed' && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        className="min-w-44 flex-1 max-md:min-h-11"
                        aria-label={t('stage7e.resolutionPlaceholder')}
                        placeholder={t('stage7e.resolutionPlaceholder')}
                        maxLength={1000}
                        value={noteVal}
                        onChange={(ev) => setResolutionNotes((cur) => ({ ...cur, [r.id]: ev.target.value }))}
                        data-testid="hr-payslip-dispute-note"
                      />
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={resolveMut.isPending && resolveMut.variables?.receiptId === r.id}
                        disabled={noteVal.trim().length === 0 || resolveMut.isPending}
                        onClick={() => resolveMut.mutate({ receiptId: r.id, resolutionNote: noteVal.trim() })}
                        data-testid="hr-payslip-dispute-resolve"
                      >
                        {t('stage7e.resolveBtn')}
                      </Button>
                    </div>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      )}
    </Card>
  );
}

export function HrPolicyPublishPanel() {
  const t = useTranslations('hrPayroll');
  const f = useFormat();
  const [selectedNoteId, setSelectedNoteId] = useState('');
  const [policyTitle, setPolicyTitle] = useState('');
  const [policyVersion, setPolicyVersion] = useState('v1');
  const [lastResult, setLastResult] = useState<HrPolicyPublishResult | null>(null);

  const notesQ = useQuery({
    ...orpc.hr.policies.notes.queryOptions({ input: {} }),
    ...ONCE,
  });

  const acksQ = useQuery({
    ...orpc.hr.policies.acknowledgements.queryOptions({ input: { limit: 200 } }),
    ...ONCE,
    gcTime: 0,
  });

  const publishMut = useMutation({
    mutationFn: () =>
      client.hr.policies.publish({
        ...(selectedNoteId ? { noteId: selectedNoteId } : {}),
        ...(policyTitle.trim() ? { policyTitle: policyTitle.trim() } : {}),
        policyVersion: policyVersion.trim() || 'v1',
      }),
    onSuccess: async (res) => {
      setLastResult(res);
      setPolicyTitle('');
      await queryClient.invalidateQueries({ queryKey: orpc.hr.policies.key() });
    },
  });

  const notes = notesQ.data?.notes ?? [];
  const notesAvailable = notesQ.data?.notesAvailable ?? false;
  const acks: readonly HrPolicyAcknowledgementView[] = acksQ.data ?? [];
  const canPublish = (selectedNoteId !== '' || policyTitle.trim().length > 0) && policyVersion.trim().length > 0;

  const handleSubmit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (!canPublish || publishMut.isPending) return;
    publishMut.mutate();
  };

  return (
    <Card className="mt-6 block space-y-4 p-4" data-testid="hr-policy-publish-panel">
      <div>
        <h2 className="text-base font-medium text-foreground">{t('stage7e.policyTitle')}</h2>
        <p className="mt-1 text-xs text-subtle-foreground">{t('stage7e.policyHint')}</p>
      </div>

      <form className="grid gap-3 sm:grid-cols-4 sm:items-end" onSubmit={handleSubmit}>
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="hr-policy-note-select">{t('stage7e.policyNoteLabel')}</Label>
          <NativeSelect
            id="hr-policy-note-select"
            className="w-full max-md:min-h-11 [&_select]:max-md:min-h-11"
            value={selectedNoteId}
            onChange={(ev) => {
              const nextId = ev.target.value;
              setSelectedNoteId(nextId);
              const matched = notes.find((n) => n.id === nextId);
              if (matched && policyTitle.trim() === '') {
                setPolicyTitle(matched.title);
              }
            }}
            data-testid="hr-policy-note-select"
          >
            <NativeSelectOption value="">{t('stage7e.policyNoteManual')}</NativeSelectOption>
            {notes.map((n) => (
              <NativeSelectOption key={n.id} value={n.id}>
                {n.title}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {notesQ.isSuccess && !notesAvailable && (
            <p className="text-xs text-muted-foreground">{t('stage7e.policyNotesOff')}</p>
          )}
        </div>

        <div className="space-y-1">
          <Label htmlFor="hr-policy-title-input">{t('stage7e.policyNameLabel')}</Label>
          <Input
            id="hr-policy-title-input"
            className="max-md:min-h-11"
            maxLength={200}
            placeholder={t('stage7e.policyNamePlaceholder')}
            value={policyTitle}
            onChange={(ev) => setPolicyTitle(ev.target.value)}
            data-testid="hr-policy-title-input"
          />
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div className="w-24 space-y-1">
            <Label htmlFor="hr-policy-version-input">{t('stage7e.policyVersionLabel')}</Label>
            <Input
              id="hr-policy-version-input"
              className="max-md:min-h-11"
              maxLength={64}
              value={policyVersion}
              onChange={(ev) => setPolicyVersion(ev.target.value)}
              data-testid="hr-policy-version-input"
            />
          </div>
          <Button
            type="submit"
            className={PHONE_TARGET}
            loading={publishMut.isPending}
            disabled={!canPublish}
            data-testid="hr-policy-publish-btn"
          >
            {t('stage7e.policyPublishBtn')}
          </Button>
        </div>
      </form>

      {publishMut.error && <ErrorText>{errorMessage(publishMut.error)}</ErrorText>}
      {lastResult && (
        <p className="text-xs text-foreground" data-testid="hr-policy-publish-summary">
          {t('stage7e.policyPublishDone', {
            published: String(lastResult.publishedCount),
            existing: String(lastResult.alreadyPublishedCount),
          })}
        </p>
      )}

      {acksQ.isPending ? (
        <TableSkeleton columns={4} rows={2} />
      ) : acksQ.error ? (
        <ErrorText>{errorMessage(acksQ.error)}</ErrorText>
      ) : acks.length === 0 ? (
        <Empty title={t('stage7e.policyEmpty')} />
      ) : (
        <DataTable
          stacked
          head={[t('stage7e.colEmployee'), t('stage7e.colPolicy'), t('stage7e.colStatus'), t('stage7e.colAckAt')]}
        >
          {acks.map((a) => (
            <TableRow key={a.id} data-testid="hr-policy-ack-row">
              <TableCell className="font-medium">{a.employeeName ?? '-'}</TableCell>
              <TableCell data-label={t('stage7e.colPolicy')}>
                <span>{a.policyTitle}</span>{' '}
                <Badge variant="outline">{a.policyVersion}</Badge>
              </TableCell>
              <TableCell data-label={t('stage7e.colStatus')}>
                <Badge variant={policyBadgeVariant(a.status)} data-testid="hr-policy-ack-status">
                  {t(`stage7e.policyStatus.${a.status}`)}
                </Badge>
              </TableCell>
              <TableCell data-label={t('stage7e.colAckAt')} className="text-xs text-muted-foreground tabular-nums">
                {a.acknowledgedAt ? f.dateTime(a.acknowledgedAt) : '-'}
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}
    </Card>
  );
}
