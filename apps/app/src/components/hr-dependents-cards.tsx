// SPDX-License-Identifier: AGPL-3.0-only
// Self-service PIT dependent registration card (/hr/my) and HR admin verification queue (/hr/employees) (#6010 Stage 9B).
// Reuses Stage 7D zero-LLM sandboxed OCR autofill (<HrIdOcrAutofill mode="self" />) without storing any raw image.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_DEPENDENT_REQUEST_STATUSES,
  HR_RELATIONS,
  vietnamToday,
  type HrDependentRequestStatus,
  type HrDependentRequestView,
  type HrIdOcrProposalDraftContract,
  type HrRelation,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { HrIdOcrAutofill } from './hr-id-ocr-autofill.tsx';
import { Empty, ErrorText, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_TARGET = 'max-md:min-h-11';
const PHONE_INPUT_TARGET = 'max-md:min-h-11 max-md:text-base';

function dependentStatusVariant(
  status: HrDependentRequestStatus,
): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'approved') return 'default';
  if (status === 'rejected') return 'destructive';
  if (status === 'pending') return 'secondary';
  return 'outline';
}

export function childAge18Status(birthDate: string | null | undefined, todayIso: string): 'turned18' | 'turning18Soon' | null {
  if (!birthDate) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate);
  if (!match) return null;
  const targetYear = Number(match[1]) + 18;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const isLeap = (targetYear % 4 === 0 && targetYear % 100 !== 0) || targetYear % 400 === 0;
  const clampedDay = month === 2 && day === 29 && !isLeap ? 28 : day;
  const eighteenth = `${String(targetYear).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
  if (eighteenth <= todayIso) return 'turned18';
  const diffDays = Math.floor((Date.parse(`${eighteenth}T00:00:00Z`) - Date.parse(`${todayIso}T00:00:00Z`)) / 86_400_000);
  if (diffDays <= 30) return 'turning18Soon';
  return null;
}

export function HrSelfDependentsCard({ linked }: { linked: boolean }) {
  const t = useTranslations('hrMy.dependents');
  const te = useTranslations('hrEmployees');
  const f = useFormat();
  const queryClient = useQueryClient();
  const today = vietnamToday();
  const formId = useId();

  const [fullName, setFullName] = useState('');
  const [relationship, setRelationship] = useState<HrRelation>('child');
  const [birthDate, setBirthDate] = useState('');
  const [registeredOn, setRegisteredOn] = useState(today);
  const [identityNumber, setIdentityNumber] = useState('');
  const [taxCode, setTaxCode] = useState('');
  const [note, setNote] = useState('');
  const [ocrDrafted, setOcrDrafted] = useState(false);

  const q = useQuery({
    ...orpc.hr.self.dependents.get.queryOptions({ input: {} }),
    ...ONCE,
    enabled: linked,
  });

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.dependents.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.dependentRequests.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.employees.key() }),
    ]);

  const submitMut = useMutation({
    mutationFn: () =>
      client.hr.self.dependents.submit({
        fullName: fullName.trim(),
        relationship,
        registeredOn,
        ...(birthDate.trim() ? { birthDate: birthDate.trim() } : {}),
        ...(identityNumber.trim() ? { identityNumber: identityNumber.trim() } : {}),
        ...(taxCode.trim() ? { taxCode: taxCode.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    onSuccess: async () => {
      setFullName('');
      setBirthDate('');
      setIdentityNumber('');
      setTaxCode('');
      setNote('');
      setOcrDrafted(false);
      await refresh();
    },
  });

  const cancelMut = useMutation({
    mutationFn: (requestId: string) => client.hr.self.dependents.cancel({ requestId }),
    onSuccess: refresh,
  });

  const handleApplyOcrDraft = (draft: HrIdOcrProposalDraftContract) => {
    if (draft.displayName) setFullName(draft.displayName);
    if (draft.birthDate) setBirthDate(draft.birthDate);
    if (draft.idNumber) setIdentityNumber(draft.idNumber);
    setOcrDrafted(true);
  };

  const canSubmit = linked && fullName.trim() !== '' && Boolean(registeredOn);
  const handleSubmit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (!canSubmit || submitMut.isPending) return;
    submitMut.mutate();
  };

  const dependents = q.data?.dependents ?? [];
  const requests = q.data?.requests ?? [];

  return (
    <Card className="mb-6 block space-y-4 p-4" data-testid="hr-my-dependents-card">
      <div>
        <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
        <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
      </div>

      {q.isPending ? (
        <TableSkeleton columns={3} rows={2} />
      ) : q.error ? (
        <ErrorText>{errorMessage(q.error)}</ErrorText>
      ) : (
        <>
          {dependents.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-sm font-medium text-foreground">{t('registeredTitle')}</h3>
              <ul className="divide-y rounded-md border" data-testid="hr-my-dependents-list">
                {dependents.map((d) => {
                  const ageStatus = d.relation === 'child' && d.endedOn === null ? childAge18Status(d.birthDate, today) : null;
                  return (
                    <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">{d.displayName}</span>
                          <Badge variant="outline">{te(`relations.${d.relation}`)}</Badge>
                          {d.endedOn && <Badge variant="secondary">{te('dependentEnded', { date: f.date(d.endedOn) })}</Badge>}
                          {ageStatus === 'turned18' && (
                            <Badge variant="destructive" data-testid="hr-my-dependent-turned-18">
                              {t('age18Ended')}
                            </Badge>
                          )}
                          {ageStatus === 'turning18Soon' && (
                            <Badge variant="secondary" data-testid="hr-my-dependent-turning-18">
                              {t('age18Soon')}
                            </Badge>
                          )}
                        </div>
                        <p className="text-xs text-subtle-foreground tabular-nums">
                          {t('registeredSummary', {
                            registeredOn: f.date(d.registeredOn),
                            birthDate: d.birthDate ? f.date(d.birthDate) : t('notProvided'),
                          })}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-1.5 text-xs">
                        <Badge variant={d.hasIdentityNumber ? 'outline' : 'secondary'}>
                          {d.hasIdentityNumber ? t('hasIdentity') : t('missingIdentity')}
                        </Badge>
                        <Badge variant={d.hasTaxCode ? 'outline' : 'secondary'}>
                          {d.hasTaxCode ? t('hasTaxCode') : t('missingTaxCode')}
                        </Badge>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          <div className="space-y-3 border-t pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-medium text-foreground">{t('formTitle')}</h3>
              {ocrDrafted && (
                <Badge variant="proposal" data-testid="hr-my-dep-ocr-badge">
                  {t('ocrDraftBadge')}
                </Badge>
              )}
            </div>

            <HrIdOcrAutofill mode="self" disabled={!linked || submitMut.isPending} onApplyDraft={handleApplyOcrDraft} />

            <form className="space-y-3" onSubmit={handleSubmit} data-testid="hr-my-dep-form">
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor={`${formId}-name`}>{t('fullName')}</Label>
                  <Input
                    id={`${formId}-name`}
                    className={PHONE_INPUT_TARGET}
                    maxLength={200}
                    value={fullName}
                    onChange={(ev) => setFullName(ev.target.value)}
                    data-testid="hr-my-dep-name"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${formId}-rel`}>{t('relationship')}</Label>
                  <NativeSelect
                    id={`${formId}-rel`}
                    className={`w-full ${PHONE_TARGET}`}
                    value={relationship}
                    onChange={(ev) => setRelationship(ev.target.value as HrRelation)}
                    data-testid="hr-my-dep-relation"
                  >
                    {HR_RELATIONS.map((rel) => (
                      <NativeSelectOption key={rel} value={rel}>
                        {te(`relations.${rel}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${formId}-reg`}>{t('registeredOn')}</Label>
                  <Input
                    id={`${formId}-reg`}
                    type="date"
                    className={PHONE_INPUT_TARGET}
                    value={registeredOn}
                    onChange={(ev) => setRegisteredOn(ev.target.value)}
                    data-testid="hr-my-dep-registered-on"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${formId}-dob`}>{t('birthDate')}</Label>
                  <Input
                    id={`${formId}-dob`}
                    type="date"
                    className={PHONE_INPUT_TARGET}
                    value={birthDate}
                    onChange={(ev) => setBirthDate(ev.target.value)}
                    data-testid="hr-my-dep-birth-date"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${formId}-id`}>{t('identityNumber')}</Label>
                  <Input
                    id={`${formId}-id`}
                    className={PHONE_INPUT_TARGET}
                    maxLength={32}
                    placeholder={t('identityPlaceholder')}
                    value={identityNumber}
                    onChange={(ev) => setIdentityNumber(ev.target.value)}
                    data-testid="hr-my-dep-identity"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${formId}-tax`}>{t('taxCode')}</Label>
                  <Input
                    id={`${formId}-tax`}
                    className={PHONE_INPUT_TARGET}
                    maxLength={32}
                    placeholder={t('taxPlaceholder')}
                    value={taxCode}
                    onChange={(ev) => setTaxCode(ev.target.value)}
                    data-testid="hr-my-dep-tax"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-end gap-3">
                <div className="min-w-60 flex-1 space-y-1">
                  <Label htmlFor={`${formId}-note`}>{t('note')}</Label>
                  <Input
                    id={`${formId}-note`}
                    className={PHONE_INPUT_TARGET}
                    maxLength={500}
                    placeholder={t('notePlaceholder')}
                    value={note}
                    onChange={(ev) => setNote(ev.target.value)}
                    data-testid="hr-my-dep-note"
                  />
                </div>
                <Button
                  type="submit"
                  className={PHONE_TARGET}
                  loading={submitMut.isPending}
                  disabled={!canSubmit}
                  data-testid="hr-my-dep-submit"
                >
                  {t('submit')}
                </Button>
              </div>
              {submitMut.error && <ErrorText>{errorMessage(submitMut.error)}</ErrorText>}
            </form>
          </div>

          <div className="space-y-2 border-t pt-3">
            <h3 className="text-sm font-medium text-foreground">{t('requestsTitle')}</h3>
            {cancelMut.error && <ErrorText>{errorMessage(cancelMut.error)}</ErrorText>}
            {requests.length === 0 ? (
              <p className="text-sm text-subtle-foreground" data-testid="hr-my-dep-requests-empty">
                {t('requestsEmpty')}
              </p>
            ) : (
              <ul className="divide-y rounded-md border" data-testid="hr-my-dep-requests-list">
                {requests.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm" data-testid="hr-my-dep-request-row">
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{r.fullName}</span>
                        <Badge variant="outline">{te(`relations.${r.relationship}`)}</Badge>
                        <Badge variant={dependentStatusVariant(r.status)}>{t(`statuses.${r.status}`)}</Badge>
                      </div>
                      <p className="text-xs text-subtle-foreground tabular-nums">
                        {t('registeredSummary', {
                          registeredOn: f.date(r.registeredOn),
                          birthDate: r.birthDate ? f.date(r.birthDate) : t('notProvided'),
                        })}
                      </p>
                      {r.note && <p className="text-xs text-subtle-foreground">{r.note}</p>}
                      {r.decisionNote && <p className="text-xs text-muted-foreground">{r.decisionNote}</p>}
                    </div>
                    {r.status === 'pending' && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={cancelMut.isPending && cancelMut.variables === r.id}
                        onClick={() => cancelMut.mutate(r.id)}
                        data-testid="hr-my-dep-cancel"
                      >
                        {t('cancel')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </Card>
  );
}

export function DependentRequestQueue() {
  const t = useTranslations('hrEmployees.dependentQueue');
  const te = useTranslations('hrEmployees');
  const tm = useTranslations('hrMy.dependents');
  const f = useFormat();
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<HrDependentRequestStatus | ''>('pending');
  const [notes, setNotes] = useState<Record<string, string>>({});

  const q = useQuery({
    ...orpc.hr.dependentRequests.list.queryOptions({
      input: {
        limit: 100,
        ...(statusFilter ? { status: statusFilter } : {}),
      },
    }),
    ...ONCE,
  });

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.dependentRequests.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.employees.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.dependents.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.today.list.queryKey() }),
    ]);

  const approveMut = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.dependentRequests.approve({ requestId, ...(note ? { note } : {}) }),
    onSuccess: refresh,
  });

  const rejectMut = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.dependentRequests.reject({ requestId, ...(note ? { note } : {}) }),
    onSuccess: refresh,
  });

  const rows: readonly HrDependentRequestView[] = q.data ?? [];

  return (
    <Card className="mt-6 block space-y-3 p-4" data-testid="hr-dependent-queue">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <NativeSelect
          aria-label={t('filterLabel')}
          className={PHONE_TARGET}
          value={statusFilter}
          onChange={(ev) => setStatusFilter((ev.target.value || '') as HrDependentRequestStatus | '')}
          data-testid="hr-dependent-queue-filter"
        >
          <NativeSelectOption value="">{t('filterAll')}</NativeSelectOption>
          {HR_DEPENDENT_REQUEST_STATUSES.map((s) => (
            <NativeSelectOption key={s} value={s}>
              {tm(`statuses.${s}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      {approveMut.error && <ErrorText>{errorMessage(approveMut.error)}</ErrorText>}
      {rejectMut.error && <ErrorText>{errorMessage(rejectMut.error)}</ErrorText>}

      {q.isPending ? (
        <TableSkeleton columns={4} rows={2} />
      ) : q.error ? (
        <ErrorText>{errorMessage(q.error)}</ErrorText>
      ) : rows.length === 0 ? (
        <Empty title={t('empty')} />
      ) : (
        <div className="space-y-2">
          {rows.map((r) => {
            const note = notes[r.id]?.trim() || undefined;
            const busy = approveMut.isPending || rejectMut.isPending;
            return (
              <div key={r.id} className="space-y-2 rounded-md border p-3 text-sm" data-testid="hr-dependent-queue-row">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{r.employeeName}</span>
                    {r.departmentName && <Badge variant="outline">{r.departmentName}</Badge>}
                    <span className="text-foreground">{r.fullName}</span>
                    <Badge variant="outline">{te(`relations.${r.relationship}`)}</Badge>
                    <Badge variant={dependentStatusVariant(r.status)}>{tm(`statuses.${r.status}`)}</Badge>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-xs">
                    <Badge variant={r.hasIdentityNumber ? 'outline' : 'secondary'}>
                      {r.hasIdentityNumber ? tm('hasIdentity') : tm('missingIdentity')}
                    </Badge>
                    <Badge variant={r.hasTaxCode ? 'outline' : 'secondary'}>
                      {r.hasTaxCode ? tm('hasTaxCode') : tm('missingTaxCode')}
                    </Badge>
                  </div>
                </div>
                <p className="text-xs text-subtle-foreground tabular-nums">
                  {tm('registeredSummary', {
                    registeredOn: f.date(r.registeredOn),
                    birthDate: r.birthDate ? f.date(r.birthDate) : tm('notProvided'),
                  })}
                </p>
                {r.note && <p className="text-xs text-subtle-foreground">{r.note}</p>}
                {r.decisionNote && <p className="text-xs text-muted-foreground">{r.decisionNote}</p>}
                {r.status === 'pending' && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      className={`min-w-48 flex-1 ${PHONE_INPUT_TARGET}`}
                      aria-label={t('notePlaceholder')}
                      placeholder={t('notePlaceholder')}
                      value={notes[r.id] ?? ''}
                      onChange={(ev) => setNotes((cur) => ({ ...cur, [r.id]: ev.target.value }))}
                      data-testid="hr-dependent-queue-note"
                    />
                    <Button
                      type="button"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={approveMut.isPending && approveMut.variables?.requestId === r.id}
                      disabled={busy}
                      onClick={() => approveMut.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-dependent-queue-approve"
                    >
                      {t('approve')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={rejectMut.isPending && rejectMut.variables?.requestId === r.id}
                      disabled={busy}
                      onClick={() => rejectMut.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-dependent-queue-reject"
                    >
                      {t('reject')}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}
