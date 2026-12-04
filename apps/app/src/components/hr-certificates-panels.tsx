// SPDX-License-Identifier: AGPL-3.0-only
// Stage 10D (#6408, S10-4) UI panels for /hr/employees and /hr/my:
// - HrCertificatesWorkspace: org-wide training/certificate expiry ledger + 30d/60d/expired filters + Ly compliance summary
// - HrEmployeeCertificatesPanel: per-employee certificate CRUD/renew/revoke panel in employee Detail
// - HrSelfCertificatesCard: read-only employee self-service view on /hr/my
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_CERTIFICATE_CATEGORIES,
  HR_CERTIFICATE_ISSUER_MAX,
  HR_CERTIFICATE_NOTE_MAX,
  HR_CERTIFICATE_NO_MAX,
  HR_CERTIFICATE_REVOKE_REASON_MAX,
  HR_CERTIFICATE_TITLE_MAX,
  vietnamToday,
  type HrCertificateCategory,
  type HrCertificateComplianceSummaryResult,
  type HrCertificateExpiryState,
  type HrCertificateListResult,
  type HrCertificateView,
  type HrEmployeeSummary,
  type HrSelfCertificateListResult,
  type HrSelfCertificateView,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, TableSkeleton } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_TARGET = 'max-md:min-h-11';

type ExpiryFilter = 'all' | '30d' | '60d' | 'expired';

const EXPIRY_BADGE_VARIANT: Record<
  HrCertificateExpiryState,
  'destructive' | 'warning' | 'success' | 'secondary' | 'outline'
> = {
  expired: 'destructive',
  expiring_soon: 'warning',
  valid: 'success',
  no_expiry: 'secondary',
  renewed: 'outline',
  revoked: 'outline',
};

function CertificateExpiryMeta({
  expiryState,
  daysRemaining,
  label,
  overdueText,
  dueTodayText,
  daysLeftText,
}: {
  expiryState: HrCertificateExpiryState;
  daysRemaining: number | null;
  label: string;
  overdueText: string | null;
  dueTodayText: string;
  daysLeftText: string | null;
}) {
  if (daysRemaining === null) {
    return (
      <Badge variant={EXPIRY_BADGE_VARIANT[expiryState]} data-testid="hr-cert-expiry-badge">
        {label}
      </Badge>
    );
  }
  const detail =
    daysRemaining < 0 ? overdueText : daysRemaining === 0 ? dueTodayText : daysLeftText;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge variant={EXPIRY_BADGE_VARIANT[expiryState]} data-testid="hr-cert-expiry-badge">
        {label}
      </Badge>
      {detail && <span className="text-xs text-subtle-foreground tabular-nums">{detail}</span>}
    </div>
  );
}

function CertificateEditorForm({
  employeeOptions,
  fixedEmployeeId,
  initial,
  mode,
  onDone,
  onCancel,
}: {
  employeeOptions?: readonly HrEmployeeSummary[];
  fixedEmployeeId?: string;
  initial?: HrCertificateView | null;
  mode: 'create' | 'edit' | 'renew';
  onDone: () => Promise<void> | void;
  onCancel: () => void;
}) {
  const t = useTranslations('hrEmployees.certificates');
  const today = vietnamToday();
  const [employeeId, setEmployeeId] = useState(
    fixedEmployeeId ?? initial?.employeeId ?? employeeOptions?.[0]?.id ?? '',
  );
  const [category, setCategory] = useState<HrCertificateCategory>(initial?.category ?? 'safety_atld');
  const [title, setTitle] = useState(initial?.title ?? '');
  const [issuer, setIssuer] = useState(initial?.issuer ?? '');
  const [certificateNo, setCertificateNo] = useState(initial?.certificateNo ?? '');
  const [issuedOn, setIssuedOn] = useState(mode === 'renew' ? today : (initial?.issuedOn ?? today));
  const [expiresOn, setExpiresOn] = useState(mode === 'renew' ? '' : (initial?.expiresOn ?? ''));
  const [reminderDays, setReminderDays] = useState<string>(
    String(initial?.renewalReminderDays === 60 ? 60 : 30),
  );
  const [note, setNote] = useState(initial?.note ?? '');

  const invalidDates = Boolean(expiresOn && issuedOn && expiresOn < issuedOn);
  const canSubmit =
    Boolean(title.trim()) &&
    Boolean(issuedOn) &&
    !invalidDates &&
    (mode !== 'create' || Boolean(employeeId));

  const saveMut = useMutation({
    mutationFn: async () => {
      const cleanExpires = expiresOn.trim() ? expiresOn.trim() : null;
      const cleanIssuer = issuer.trim() ? issuer.trim() : null;
      const cleanNo = certificateNo.trim() ? certificateNo.trim() : null;
      const cleanNote = note.trim() ? note.trim() : null;
      const reminder = reminderDays === '60' ? 60 : 30;
      if (mode === 'create') {
        return client.hr.certificates.create({
          employeeId,
          category,
          title: title.trim(),
          issuer: cleanIssuer,
          certificateNo: cleanNo,
          issuedOn,
          expiresOn: cleanExpires,
          renewalReminderDays: reminder,
          note: cleanNote,
        });
      }
      if (mode === 'edit' && initial) {
        return client.hr.certificates.update({
          certificateId: initial.id,
          category,
          title: title.trim(),
          issuer: cleanIssuer,
          certificateNo: cleanNo,
          issuedOn,
          expiresOn: cleanExpires,
          renewalReminderDays: reminder,
          note: cleanNote,
        });
      }
      return client.hr.certificates.renew({
        certificateId: initial!.id,
        title: title.trim(),
        issuer: cleanIssuer,
        certificateNo: cleanNo,
        issuedOn,
        expiresOn: cleanExpires,
        renewalReminderDays: reminder,
        note: cleanNote,
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await onDone();
    },
  });

  const handleSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    if (!canSubmit || saveMut.isPending) return;
    saveMut.mutate();
  };

  const formId = fixedEmployeeId ?? initial?.id ?? 'org';

  return (
    <form className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-2 lg:grid-cols-3" onSubmit={handleSubmit} data-testid="hr-cert-form">
      {mode === 'create' && !fixedEmployeeId && employeeOptions && (
        <div className="space-y-1">
          <Label htmlFor={`hr-cert-emp-${formId}`}>{t('employeeLabel')}</Label>
          <NativeSelect
            id={`hr-cert-emp-${formId}`}
            className={PHONE_TARGET}
            value={employeeId}
            onChange={(ev) => setEmployeeId(ev.target.value)}
            data-testid="hr-cert-employee"
          >
            {employeeOptions.map((emp) => (
              <NativeSelectOption key={emp.id} value={emp.id}>
                {emp.displayName}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
      {mode !== 'renew' && (
        <div className="space-y-1">
          <Label htmlFor={`hr-cert-cat-${formId}`}>{t('categoryLabel')}</Label>
          <NativeSelect
            id={`hr-cert-cat-${formId}`}
            className={PHONE_TARGET}
            value={category}
            onChange={(ev) => setCategory(ev.target.value as HrCertificateCategory)}
            data-testid="hr-cert-category"
          >
            {HR_CERTIFICATE_CATEGORIES.map((cat) => (
              <NativeSelectOption key={cat} value={cat}>
                {t(`categories.${cat}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-title-${formId}`}>{t('titleLabel')}</Label>
        <Input
          id={`hr-cert-title-${formId}`}
          className={PHONE_TARGET}
          value={title}
          maxLength={HR_CERTIFICATE_TITLE_MAX}
          placeholder={t('titlePlaceholder')}
          onChange={(ev) => setTitle(ev.target.value)}
          data-testid="hr-cert-title"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-issuer-${formId}`}>{t('issuerLabel')}</Label>
        <Input
          id={`hr-cert-issuer-${formId}`}
          className={PHONE_TARGET}
          value={issuer}
          maxLength={HR_CERTIFICATE_ISSUER_MAX}
          placeholder={t('issuerPlaceholder')}
          onChange={(ev) => setIssuer(ev.target.value)}
          data-testid="hr-cert-issuer"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-no-${formId}`}>{t('certNoLabel')}</Label>
        <Input
          id={`hr-cert-no-${formId}`}
          className={PHONE_TARGET}
          value={certificateNo}
          maxLength={HR_CERTIFICATE_NO_MAX}
          onChange={(ev) => setCertificateNo(ev.target.value)}
          data-testid="hr-cert-no"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-issued-${formId}`}>{t('issuedOnLabel')}</Label>
        <Input
          id={`hr-cert-issued-${formId}`}
          type="date"
          className={PHONE_TARGET}
          value={issuedOn}
          onChange={(ev) => setIssuedOn(ev.target.value)}
          data-testid="hr-cert-issued-on"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-expires-${formId}`}>{t('expiresOnLabel')}</Label>
        <Input
          id={`hr-cert-expires-${formId}`}
          type="date"
          className={PHONE_TARGET}
          value={expiresOn}
          onChange={(ev) => setExpiresOn(ev.target.value)}
          data-testid="hr-cert-expires-on"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-cert-reminder-${formId}`}>{t('reminderDaysLabel')}</Label>
        <NativeSelect
          id={`hr-cert-reminder-${formId}`}
          className={PHONE_TARGET}
          value={reminderDays}
          onChange={(ev) => setReminderDays(ev.target.value)}
          data-testid="hr-cert-reminder"
        >
          <NativeSelectOption value="30">{t('reminder30')}</NativeSelectOption>
          <NativeSelectOption value="60">{t('reminder60')}</NativeSelectOption>
        </NativeSelect>
      </div>
      <div className="space-y-1 sm:col-span-2 lg:col-span-3">
        <Label htmlFor={`hr-cert-note-${formId}`}>{t('noteLabel')}</Label>
        <Textarea
          id={`hr-cert-note-${formId}`}
          className={PHONE_TARGET}
          rows={2}
          maxLength={HR_CERTIFICATE_NOTE_MAX}
          value={note}
          onChange={(ev) => setNote(ev.target.value)}
          data-testid="hr-cert-note"
        />
      </div>
      {saveMut.error && (
        <div className="sm:col-span-2 lg:col-span-3">
          <ErrorText>{errorMessage(saveMut.error)}</ErrorText>
        </div>
      )}
      <div className="flex flex-wrap gap-2 sm:col-span-2 lg:col-span-3">
        <Button
          type="submit"
          size="sm"
          className={PHONE_TARGET}
          loading={saveMut.isPending}
          disabled={!canSubmit}
          data-testid="hr-cert-submit-btn"
        >
          {mode === 'create'
            ? t('saveBtn')
            : mode === 'edit'
              ? t('updateBtn')
              : t('confirmRenewBtn')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={PHONE_TARGET}
          onClick={onCancel}
          data-testid="hr-cert-cancel-btn"
        >
          {t('cancelBtn')}
        </Button>
      </div>
    </form>
  );
}

export function HrCertificatesWorkspace({
  employees,
  entities,
  initialSummaryResult = null,
}: {
  employees: readonly HrEmployeeSummary[];
  entities: readonly LegalEntity[];
  initialSummaryResult?: HrCertificateComplianceSummaryResult | null;
}) {
  const t = useTranslations('hrEmployees.certificates');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  const [legalEntityId, setLegalEntityId] = useState('');
  const [category, setCategory] = useState('');
  const [statusFilter, setStatusFilter] = useState<'valid' | 'renewed' | 'revoked' | 'all'>('valid');
  const [expiryFilter, setExpiryFilter] = useState<ExpiryFilter>('all');
  const [composerMode, setComposerMode] = useState<'none' | 'create' | 'edit' | 'renew'>('none');
  const [activeItem, setActiveItem] = useState<HrCertificateView | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [summaryResult, setSummaryResult] = useState<HrCertificateComplianceSummaryResult | null>(
    initialSummaryResult,
  );

  const listInput = {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(category ? { category: category as HrCertificateCategory } : {}),
    status: statusFilter,
    ...(expiryFilter === '30d' || expiryFilter === '60d' ? { expiringWindow: expiryFilter } : {}),
    ...(expiryFilter === 'expired' ? { expiredOnly: true } : {}),
  };

  const listQ = useQuery({
    ...orpc.hr.certificates.list.queryOptions({ input: listInput }),
    ...ONCE,
    gcTime: 0,
  });

  const revokeMut = useMutation({
    mutationFn: ({ certificateId, reason }: { certificateId: string; reason: string }) =>
      client.hr.certificates.revoke({
        certificateId,
        reason: reason.trim() ? reason.trim() : null,
      }),
    onSuccess: async () => {
      setRevokingId(null);
      setRevokeReason('');
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await listQ.refetch();
    },
  });

  const summaryMut = useMutation({
    mutationFn: () =>
      client.hr.certificates.complianceSummary({
        ...(legalEntityId ? { legalEntityId } : {}),
        language: locale === 'en' ? 'en' : 'vi',
      }),
    onSuccess: (res) => setSummaryResult(res),
  });

  const data: HrCertificateListResult | undefined = listQ.data;
  const items = data?.items ?? [];
  const counts = data?.counts ?? {
    total: 0,
    valid: 0,
    expiring30d: 0,
    expiring60d: 0,
    expired: 0,
    renewed: 0,
    revoked: 0,
  };
  const activeEmployees = employees.filter((e) => e.status === 'active');

  return (
    <Card className="mt-6 block space-y-4 p-4" data-testid="hr-certificates-workspace">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={summaryMut.isPending}
            onClick={() => summaryMut.mutate()}
            data-testid="hr-cert-ly-summary-btn"
          >
            {t('lySummaryBtn')}
          </Button>
          {activeEmployees.length > 0 && (
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => {
                if (composerMode === 'create') {
                  setComposerMode('none');
                  setActiveItem(null);
                } else {
                  setActiveItem(null);
                  setComposerMode('create');
                }
              }}
              data-testid="hr-cert-add-toggle"
            >
              {composerMode === 'create' ? t('closeFormBtn') : t('addBtn')}
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary" data-testid="hr-cert-badge-valid">
          {t('badgeValid', { count: f.number(counts.valid) })}
        </Badge>
        <Badge variant={counts.expiring30d > 0 ? 'warning' : 'outline'} data-testid="hr-cert-badge-exp30">
          {t('badgeExpiring30', { count: f.number(counts.expiring30d) })}
        </Badge>
        <Badge variant={counts.expired > 0 ? 'destructive' : 'outline'} data-testid="hr-cert-badge-expired">
          {t('badgeExpired', { count: f.number(counts.expired) })}
        </Badge>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="xs"
          variant={expiryFilter === 'all' ? 'default' : 'outline'}
          aria-pressed={expiryFilter === 'all'}
          className={PHONE_TARGET}
          onClick={() => setExpiryFilter('all')}
          data-testid="hr-cert-filter-all"
        >
          {t('filterAllBtn', { count: f.number(counts.total) })}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={expiryFilter === '30d' ? 'default' : 'outline'}
          aria-pressed={expiryFilter === '30d'}
          className={PHONE_TARGET}
          onClick={() => setExpiryFilter((cur) => (cur === '30d' ? 'all' : '30d'))}
          data-testid="hr-cert-filter-30d"
        >
          {t('filterExpiring30Btn', { count: f.number(counts.expiring30d) })}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={expiryFilter === '60d' ? 'default' : 'outline'}
          aria-pressed={expiryFilter === '60d'}
          className={PHONE_TARGET}
          onClick={() => setExpiryFilter((cur) => (cur === '60d' ? 'all' : '60d'))}
          data-testid="hr-cert-filter-60d"
        >
          {t('filterExpiring60Btn', { count: f.number(counts.expiring60d) })}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={expiryFilter === 'expired' ? 'default' : 'outline'}
          aria-pressed={expiryFilter === 'expired'}
          className={PHONE_TARGET}
          onClick={() => setExpiryFilter((cur) => (cur === 'expired' ? 'all' : 'expired'))}
          data-testid="hr-cert-filter-expired"
        >
          {t('filterExpiredBtn', { count: f.number(counts.expired) })}
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        {entities.length > 1 && (
          <NativeSelect
            aria-label={t('filterEntityAria')}
            className={PHONE_TARGET}
            value={legalEntityId}
            onChange={(ev) => setLegalEntityId(ev.target.value)}
            data-testid="hr-cert-entity-filter"
          >
            <NativeSelectOption value="">{t('allEntities')}</NativeSelectOption>
            {entities.map((ent) => (
              <NativeSelectOption key={ent.id} value={ent.id}>
                {ent.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
        <NativeSelect
          aria-label={t('filterCategoryAria')}
          className={PHONE_TARGET}
          value={category}
          onChange={(ev) => setCategory(ev.target.value)}
          data-testid="hr-cert-category-filter"
        >
          <NativeSelectOption value="">{t('allCategories')}</NativeSelectOption>
          {HR_CERTIFICATE_CATEGORIES.map((cat) => (
            <NativeSelectOption key={cat} value={cat}>
              {t(`categories.${cat}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label={t('filterStatusAria')}
          className={PHONE_TARGET}
          value={statusFilter}
          onChange={(ev) => setStatusFilter(ev.target.value as 'valid' | 'renewed' | 'revoked' | 'all')}
          data-testid="hr-cert-status-filter"
        >
          <NativeSelectOption value="valid">{t('statuses.valid')}</NativeSelectOption>
          <NativeSelectOption value="renewed">{t('statuses.renewed')}</NativeSelectOption>
          <NativeSelectOption value="revoked">{t('statuses.revoked')}</NativeSelectOption>
          <NativeSelectOption value="all">{t('allStatuses')}</NativeSelectOption>
        </NativeSelect>
      </div>

      {summaryMut.error && <ErrorText>{errorMessage(summaryMut.error)}</ErrorText>}

      {summaryResult && (
        <div className="space-y-2 rounded-md border bg-muted/20 p-3 text-sm" data-testid="hr-cert-ly-summary">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={summaryResult.status === 'used' ? 'proposal' : 'outline'}
              data-testid="hr-cert-ai-badge"
            >
              {t(`aiStates.${summaryResult.status}`)}
            </Badge>
          </div>
          <p className="text-xs text-foreground" data-testid="hr-cert-ly-summary-text">
            {summaryResult.summary}
          </p>
          {summaryResult.checklist.length > 0 && (
            <div>
              <p className="text-xs font-medium text-subtle-foreground">{t('lyChecklistHeading')}</p>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-foreground">
                {summaryResult.checklist.map((item, idx) => (
                  <li key={`${idx}-${item}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {composerMode !== 'none' && (
        <CertificateEditorForm
          key={`${composerMode}-${activeItem?.id ?? 'new'}`}
          employeeOptions={activeEmployees}
          initial={activeItem}
          mode={composerMode}
          onDone={async () => {
            setComposerMode('none');
            setActiveItem(null);
            await listQ.refetch();
          }}
          onCancel={() => {
            setComposerMode('none');
            setActiveItem(null);
          }}
        />
      )}

      {revokeMut.error && <ErrorText>{errorMessage(revokeMut.error)}</ErrorText>}

      {listQ.isPending ? (
        <TableSkeleton columns={5} rows={3} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : items.length === 0 ? (
        <p className="text-sm text-subtle-foreground" data-testid="hr-cert-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b text-subtle-foreground">
                <th scope="col" className="py-2 pr-3 font-medium">
                  {t('colEmployee')}
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  {t('colCertificate')}
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  {t('colDates')}
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  {t('colStatus')}
                </th>
                <th scope="col" className="py-2 text-right font-medium">
                  {t('colActions')}
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id} className="border-b last:border-b-0" data-testid="hr-cert-row">
                  <td className="py-2 pr-3">
                    <div className="font-medium text-foreground">{item.employeeName}</div>
                    {item.departmentName && <div className="text-subtle-foreground">{item.departmentName}</div>}
                  </td>
                  <td className="py-2 pr-3">
                    <div className="font-medium text-foreground">{item.title}</div>
                    <div className="text-subtle-foreground">
                      {t(`categories.${item.category}`)}
                      {item.issuer ? ` | ${item.issuer}` : ''}
                      {item.certificateNo ? ` | #${item.certificateNo}` : ''}
                    </div>
                    {item.note && <div className="text-subtle-foreground">{item.note}</div>}
                  </td>
                  <td className="py-2 pr-3 text-subtle-foreground tabular-nums">
                    <div>{t('issuedInline', { date: f.date(item.issuedOn) })}</div>
                    <div>
                      {item.expiresOn
                        ? t('expiresInline', { date: f.date(item.expiresOn) })
                        : t('noExpiryLabel')}
                    </div>
                  </td>
                  <td className="py-2 pr-3">
                    <CertificateExpiryMeta
                      expiryState={item.expiryState}
                      daysRemaining={item.daysRemaining}
                      label={t(`expiryStates.${item.expiryState}`)}
                      overdueText={item.daysRemaining !== null && item.daysRemaining < 0 ? t('overdueInline', { days: String(Math.abs(item.daysRemaining)) }) : null}
                      dueTodayText={t('dueTodayInline')}
                      daysLeftText={item.daysRemaining !== null && item.daysRemaining > 0 ? t('daysLeftInline', { days: String(item.daysRemaining) }) : null}
                    />
                  </td>
                  <td className="py-2 text-right">
                    {item.status === 'valid' && item.employeeStatus === 'active' && (
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => {
                            setActiveItem(item);
                            setComposerMode('edit');
                          }}
                          data-testid="hr-cert-edit-btn"
                        >
                          {t('editBtn')}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => {
                            setActiveItem(item);
                            setComposerMode('renew');
                          }}
                          data-testid="hr-cert-renew-btn"
                        >
                          {t('renewBtn')}
                        </Button>
                        {revokingId === item.id ? (
                          <div className="flex flex-wrap items-center gap-1">
                            <Input
                              aria-label={t('revokeReasonLabel')}
                              className={`h-8 w-40 text-xs ${PHONE_TARGET}`}
                              placeholder={t('revokeReasonLabel')}
                              maxLength={HR_CERTIFICATE_REVOKE_REASON_MAX}
                              value={revokeReason}
                              onChange={(ev) => setRevokeReason(ev.target.value)}
                              data-testid="hr-cert-revoke-reason"
                            />
                            <Button
                              type="button"
                              size="xs"
                              variant="destructive"
                              className={PHONE_TARGET}
                              loading={revokeMut.isPending}
                              onClick={() =>
                                revokeMut.mutate({ certificateId: item.id, reason: revokeReason })
                              }
                              data-testid="hr-cert-revoke-confirm"
                            >
                              {t('confirmRevokeBtn')}
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              className={PHONE_TARGET}
                              onClick={() => {
                                setRevokingId(null);
                                setRevokeReason('');
                              }}
                              data-testid="hr-cert-revoke-cancel"
                            >
                              {t('cancelBtn')}
                            </Button>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            className={PHONE_TARGET}
                            onClick={() => {
                              setRevokingId(item.id);
                              setRevokeReason('');
                            }}
                            data-testid="hr-cert-revoke-btn"
                          >
                            {t('revokeBtn')}
                          </Button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

export function HrEmployeeCertificatesPanel({
  employeeId,
  active,
  initialConfirmRevokeId = null,
}: {
  employeeId: string;
  active: boolean;
  initialConfirmRevokeId?: string | null;
}) {
  const t = useTranslations('hrEmployees.certificates');
  const f = useFormat();

  const [prevEmpId, setPrevEmpId] = useState(employeeId);
  const [composerMode, setComposerMode] = useState<'none' | 'create' | 'edit' | 'renew'>('none');
  const [activeItem, setActiveItem] = useState<HrCertificateView | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(initialConfirmRevokeId);

  if (prevEmpId !== employeeId) {
    setPrevEmpId(employeeId);
    setComposerMode('none');
    setActiveItem(null);
    setConfirmRevokeId(null);
  }

  const listQ = useQuery({
    ...orpc.hr.certificates.list.queryOptions({ input: { employeeId, status: 'all' } }),
    ...ONCE,
    gcTime: 0,
  });

  const revokeMut = useMutation({
    mutationFn: (certificateId: string) => client.hr.certificates.revoke({ certificateId }),
    onSuccess: async () => {
      setConfirmRevokeId(null);
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await listQ.refetch();
    },
  });

  const items = listQ.data?.items ?? [];

  return (
    <Card className="mt-4 block space-y-4 p-4" data-testid="hr-employee-certificates-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('employeeProfileTitle')}</h3>
          <p className="mt-1 text-xs text-subtle-foreground">{t('employeeProfileSubtitle')}</p>
        </div>
        {active && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => {
              if (composerMode === 'create') {
                setComposerMode('none');
                setActiveItem(null);
              } else {
                setActiveItem(null);
                setComposerMode('create');
              }
            }}
            data-testid="hr-emp-cert-add-btn"
          >
            {composerMode === 'create' ? t('closeFormBtn') : t('addBtn')}
          </Button>
        )}
      </div>

      {composerMode !== 'none' && (
        <CertificateEditorForm
          key={`${employeeId}-${composerMode}-${activeItem?.id ?? 'new'}`}
          fixedEmployeeId={employeeId}
          initial={activeItem}
          mode={composerMode}
          onDone={async () => {
            setComposerMode('none');
            setActiveItem(null);
            await listQ.refetch();
          }}
          onCancel={() => {
            setComposerMode('none');
            setActiveItem(null);
          }}
        />
      )}

      {revokeMut.error && <ErrorText>{errorMessage(revokeMut.error)}</ErrorText>}

      {listQ.isPending ? (
        <TableSkeleton columns={4} rows={2} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : items.length === 0 ? (
        <p className="text-sm text-subtle-foreground" data-testid="hr-emp-cert-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="space-y-2">
          {items.map((item) => (
            <div key={item.id} className="flex flex-wrap items-start justify-between gap-2 rounded-md border p-3 text-xs" data-testid="hr-emp-cert-row">
              <div className="space-y-1">
                <div className="font-medium text-foreground">{item.title}</div>
                <div className="text-subtle-foreground">
                  {t(`categories.${item.category}`)}
                  {item.issuer ? ` | ${item.issuer}` : ''}
                  {item.certificateNo ? ` | #${item.certificateNo}` : ''}
                </div>
                <div className="text-subtle-foreground tabular-nums">
                  {t('issuedInline', { date: f.date(item.issuedOn) })}
                  {' | '}
                  {item.expiresOn
                    ? t('expiresInline', { date: f.date(item.expiresOn) })
                    : t('noExpiryLabel')}
                </div>
                <CertificateExpiryMeta
                  expiryState={item.expiryState}
                  daysRemaining={item.daysRemaining}
                  label={t(`expiryStates.${item.expiryState}`)}
                  overdueText={item.daysRemaining !== null && item.daysRemaining < 0 ? t('overdueInline', { days: String(Math.abs(item.daysRemaining)) }) : null}
                  dueTodayText={t('dueTodayInline')}
                  daysLeftText={item.daysRemaining !== null && item.daysRemaining > 0 ? t('daysLeftInline', { days: String(item.daysRemaining) }) : null}
                />
              </div>
              {active && item.status === 'valid' && (
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setActiveItem(item);
                      setComposerMode('edit');
                    }}
                  >
                    {t('editBtn')}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setActiveItem(item);
                      setComposerMode('renew');
                    }}
                  >
                    {t('renewBtn')}
                  </Button>
                  {confirmRevokeId === item.id ? (
                    <>
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive"
                        className={PHONE_TARGET}
                        loading={revokeMut.isPending && revokeMut.variables === item.id}
                        onClick={() => revokeMut.mutate(item.id)}
                        data-testid="hr-emp-cert-revoke-confirm"
                      >
                        {t('confirmRevokeBtn')}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className={PHONE_TARGET}
                        onClick={() => setConfirmRevokeId(null)}
                        data-testid="hr-emp-cert-revoke-cancel"
                      >
                        {t('cancelBtn')}
                      </Button>
                    </>
                  ) : (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className={PHONE_TARGET}
                      onClick={() => setConfirmRevokeId(item.id)}
                      data-testid="hr-emp-cert-revoke-btn"
                    >
                      {t('revokeBtn')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

export function HrSelfCertificatesCard() {
  const t = useTranslations('hrMy.certificates');
  const f = useFormat();
  const [filter, setFilter] = useState<'all' | 'expiring' | 'expired'>('all');

  const listInput =
    filter === 'expired'
      ? { expiredOnly: true }
      : filter === 'expiring'
        ? { expiringWindow: '60d' as const }
        : {};

  const q = useQuery({
    ...orpc.hr.self.certificates.list.queryOptions({ input: listInput }),
    ...ONCE,
    gcTime: 0,
  });

  const data: HrSelfCertificateListResult | undefined = q.data;
  const items: readonly HrSelfCertificateView[] = data?.items ?? [];
  const counts = data?.counts ?? { total: 0, valid: 0, expiringSoon: 0, expired: 0 };

  return (
    <Card className="mt-6 block space-y-3 p-4" data-testid="hr-my-certificates">
      <div>
        <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
        <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="xs"
          variant={filter === 'all' ? 'default' : 'outline'}
          aria-pressed={filter === 'all'}
          className={PHONE_TARGET}
          onClick={() => setFilter('all')}
          data-testid="hr-my-cert-filter-all"
        >
          {t('filterAllBtn', { count: f.number(counts.total) })}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={filter === 'expiring' ? 'default' : 'outline'}
          aria-pressed={filter === 'expiring'}
          className={PHONE_TARGET}
          onClick={() => setFilter((cur) => (cur === 'expiring' ? 'all' : 'expiring'))}
          data-testid="hr-my-cert-filter-expiring"
        >
          {t('filterExpiringBtn', { count: f.number(counts.expiringSoon) })}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={filter === 'expired' ? 'default' : 'outline'}
          aria-pressed={filter === 'expired'}
          className={PHONE_TARGET}
          onClick={() => setFilter((cur) => (cur === 'expired' ? 'all' : 'expired'))}
          data-testid="hr-my-cert-filter-expired"
        >
          {t('filterExpiredBtn', { count: f.number(counts.expired) })}
        </Button>
      </div>
      {q.isPending ? (
        <TableSkeleton columns={3} rows={2} />
      ) : q.error ? (
        <ErrorText>{errorMessage(q.error)}</ErrorText>
      ) : items.length === 0 ? (
        <p className="text-sm text-subtle-foreground" data-testid="hr-my-certificates-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[480px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b text-subtle-foreground">
                <th scope="col" className="py-2 pr-3 font-medium">
                  {t('colCertificate')}
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  {t('colDates')}
                </th>
                <th scope="col" className="py-2 font-medium">
                  {t('colStatus')}
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id} className="border-b last:border-b-0" data-testid="hr-my-cert-row">
                  <td className="py-2 pr-3">
                    <div className="font-medium text-foreground">{item.title}</div>
                    <div className="text-subtle-foreground">
                      {t(`categories.${item.category}`)}
                      {item.issuer ? ` | ${item.issuer}` : ''}
                      {item.certificateNo ? ` | #${item.certificateNo}` : ''}
                    </div>
                  </td>
                  <td className="py-2 pr-3 text-subtle-foreground tabular-nums">
                    <div>{t('issuedInline', { date: f.date(item.issuedOn) })}</div>
                    <div>
                      {item.expiresOn
                        ? t('expiresInline', { date: f.date(item.expiresOn) })
                        : t('noExpiryLabel')}
                    </div>
                  </td>
                  <td className="py-2">
                    <CertificateExpiryMeta
                      expiryState={item.expiryState}
                      daysRemaining={item.daysRemaining}
                      label={t(`expiryStates.${item.expiryState}`)}
                      overdueText={item.daysRemaining !== null && item.daysRemaining < 0 ? t('overdueInline', { days: String(Math.abs(item.daysRemaining)) }) : null}
                      dueTodayText={t('dueTodayInline')}
                      daysLeftText={item.daysRemaining !== null && item.daysRemaining > 0 ? t('daysLeftInline', { days: String(item.daysRemaining) }) : null}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
