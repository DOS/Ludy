// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 12A (#6670, S12-1) UI panels for /hr/employees and /hr/my:
// - HrEmployeeDocumentsWorkspace: org-wide Document Vault & Mandatory Onboarding Checklist + Ly gap summary
// - HrEmployeeDocumentsPanel: per-employee Document Vault & Mandatory Checklist panel in employee Detail
// - HrSelfEmployeeDocumentsCard: employee self-service Document Vault + self-upload card on /hr/my
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type ChangeEvent, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_EMPLOYEE_DOCUMENT_ISSUER_MAX,
  HR_EMPLOYEE_DOCUMENT_KINDS,
  HR_EMPLOYEE_DOCUMENT_NOTES_MAX,
  HR_EMPLOYEE_DOCUMENT_STATUSES,
  HR_EMPLOYEE_DOCUMENT_TITLE_MAX,
  type HrEmployeeDocumentChecklistResult,
  type HrEmployeeDocumentChecklistState,
  type HrEmployeeDocumentChecklistSummaryResult,
  type HrEmployeeDocumentExpiryState,
  type HrEmployeeDocumentKind,
  type HrEmployeeDocumentListResult,
  type HrEmployeeDocumentStatus,
  type HrEmployeeDocumentView,
  type HrEmployeeSummary,
  type HrSelfEmployeeDocumentListResult,
  type HrSelfEmployeeDocumentView,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, LoadError, TableSkeleton } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient, uploadFiles } from '../lib/api.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_TARGET = 'max-md:min-h-11';

type ExpiryFilter = 'all' | 'pending_review' | '30d' | '60d' | 'expired';

const EXPIRY_BADGE_VARIANT: Record<
  HrEmployeeDocumentExpiryState,
  'destructive' | 'warning' | 'success' | 'secondary' | 'outline'
> = {
  expired: 'destructive',
  expiring_soon: 'warning',
  pending_review: 'warning',
  valid: 'success',
  no_expiry: 'secondary',
  revoked: 'outline',
};

const CHECKLIST_BADGE_VARIANT: Record<
  HrEmployeeDocumentChecklistState,
  'success' | 'warning' | 'destructive' | 'outline'
> = {
  valid: 'success',
  pending_review: 'warning',
  expired: 'destructive',
  missing: 'outline',
};

function DocumentExpiryMeta({
  expiryState,
  daysRemaining,
  label,
  overdueText,
  dueTodayText,
  daysLeftText,
}: {
  expiryState: HrEmployeeDocumentExpiryState;
  daysRemaining: number | null;
  label: string;
  overdueText: string | null;
  dueTodayText: string;
  daysLeftText: string | null;
}) {
  if (daysRemaining === null) {
    return (
      <Badge variant={EXPIRY_BADGE_VARIANT[expiryState]} data-testid="hr-doc-expiry-badge">
        {label}
      </Badge>
    );
  }
  const detail =
    daysRemaining < 0 ? overdueText : daysRemaining === 0 ? dueTodayText : daysLeftText;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge variant={EXPIRY_BADGE_VARIANT[expiryState]} data-testid="hr-doc-expiry-badge">
        {label}
      </Badge>
      {detail && <span className="text-xs text-subtle-foreground tabular-nums">{detail}</span>}
    </div>
  );
}

function DocumentEditorForm({
  employeeOptions,
  fixedEmployeeId,
  initial,
  onDone,
  onCancel,
}: {
  employeeOptions?: readonly HrEmployeeSummary[];
  fixedEmployeeId?: string;
  initial?: HrEmployeeDocumentView | null;
  onDone: () => Promise<void> | void;
  onCancel: () => void;
}) {
  const t = useTranslations('hrEmployees.documents');
  const [employeeId, setEmployeeId] = useState(
    fixedEmployeeId ?? initial?.employeeId ?? employeeOptions?.[0]?.id ?? '',
  );
  const [documentKind, setDocumentKind] = useState<HrEmployeeDocumentKind>(
    initial?.documentKind ?? 'cccd_id',
  );
  const [title, setTitle] = useState(initial?.title ?? '');
  const [fileId, setFileId] = useState<string | null>(initial?.fileId ?? null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [issuer, setIssuer] = useState(initial?.issuer ?? '');
  const [issuedOn, setIssuedOn] = useState(initial?.issuedOn ?? '');
  const [expiresOn, setExpiresOn] = useState(initial?.expiresOn ?? '');
  const [notes, setNotes] = useState(initial?.notes ?? '');

  const invalidDates = Boolean(issuedOn && expiresOn && expiresOn < issuedOn);
  const canSubmit =
    Boolean(title.trim()) &&
    !invalidDates &&
    !uploading &&
    Boolean(fixedEmployeeId ?? employeeId);

  const handleFileChange = async (ev: ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    setUploadError(null);
    setUploading(true);
    try {
      const uploaded = await uploadFiles([file], 'hr_evidence');
      const stored = uploaded.files[0];
      if (stored) {
        setFileId(stored.fileId);
        if (!title.trim()) {
          setTitle(file.name.slice(0, HR_EMPLOYEE_DOCUMENT_TITLE_MAX));
        }
      }
    } catch (err) {
      setUploadError(errorMessage(err));
    } finally {
      setUploading(false);
    }
  };

  const saveMut = useMutation({
    mutationFn: async () =>
      client.hr.employeeDocuments.upsert({
        ...(initial ? { documentId: initial.id } : {}),
        employeeId: fixedEmployeeId ?? employeeId,
        documentKind,
        title: title.trim(),
        fileId,
        issuer: issuer.trim() ? issuer.trim() : null,
        issuedOn: issuedOn.trim() ? issuedOn.trim() : null,
        expiresOn: expiresOn.trim() ? expiresOn.trim() : null,
        notes: notes.trim() ? notes.trim() : null,
      }),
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
    <form
      className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-2 lg:grid-cols-3"
      onSubmit={handleSubmit}
      data-testid="hr-doc-form"
    >
      {!initial && !fixedEmployeeId && employeeOptions && (
        <div className="space-y-1">
          <Label htmlFor={`hr-doc-emp-${formId}`}>{t('employeeLabel')}</Label>
          <NativeSelect
            id={`hr-doc-emp-${formId}`}
            className={PHONE_TARGET}
            value={employeeId}
            onChange={(ev) => setEmployeeId(ev.target.value)}
            data-testid="hr-doc-employee"
          >
            {employeeOptions.map((emp) => (
              <NativeSelectOption key={emp.id} value={emp.id}>
                {emp.displayName}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor={`hr-doc-kind-${formId}`}>{t('kindLabel')}</Label>
        <NativeSelect
          id={`hr-doc-kind-${formId}`}
          className={PHONE_TARGET}
          value={documentKind}
          onChange={(ev) => setDocumentKind(ev.target.value as HrEmployeeDocumentKind)}
          data-testid="hr-doc-kind"
        >
          {HR_EMPLOYEE_DOCUMENT_KINDS.map((kind) => (
            <NativeSelectOption key={kind} value={kind}>
              {t(`kinds.${kind}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-doc-title-${formId}`}>{t('titleLabel')}</Label>
        <Input
          id={`hr-doc-title-${formId}`}
          className={PHONE_TARGET}
          value={title}
          maxLength={HR_EMPLOYEE_DOCUMENT_TITLE_MAX}
          placeholder={t('titlePlaceholder')}
          onChange={(ev) => setTitle(ev.target.value)}
          data-testid="hr-doc-title"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-doc-file-${formId}`}>{t('fileLabel')}</Label>
        <Input
          id={`hr-doc-file-${formId}`}
          type="file"
          className={PHONE_TARGET}
          onChange={handleFileChange}
          data-testid="hr-doc-file"
        />
        {uploading && <p className="text-xs text-subtle-foreground">{t('uploadingFile')}</p>}
        {fileId && <p className="text-xs text-subtle-foreground">{t('fileAttached', { id: fileId.slice(0, 8) })}</p>}
        {uploadError && <ErrorText>{uploadError}</ErrorText>}
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-doc-issuer-${formId}`}>{t('issuerLabel')}</Label>
        <Input
          id={`hr-doc-issuer-${formId}`}
          className={PHONE_TARGET}
          value={issuer}
          maxLength={HR_EMPLOYEE_DOCUMENT_ISSUER_MAX}
          placeholder={t('issuerPlaceholder')}
          onChange={(ev) => setIssuer(ev.target.value)}
          data-testid="hr-doc-issuer"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-doc-issued-${formId}`}>{t('issuedOnLabel')}</Label>
        <Input
          id={`hr-doc-issued-${formId}`}
          type="date"
          className={PHONE_TARGET}
          value={issuedOn}
          onChange={(ev) => setIssuedOn(ev.target.value)}
          data-testid="hr-doc-issued-on"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`hr-doc-expires-${formId}`}>{t('expiresOnLabel')}</Label>
        <Input
          id={`hr-doc-expires-${formId}`}
          type="date"
          className={PHONE_TARGET}
          value={expiresOn}
          onChange={(ev) => setExpiresOn(ev.target.value)}
          data-testid="hr-doc-expires-on"
        />
      </div>
      <div className="space-y-1 sm:col-span-2 lg:col-span-3">
        <Label htmlFor={`hr-doc-notes-${formId}`}>{t('notesLabel')}</Label>
        <Textarea
          id={`hr-doc-notes-${formId}`}
          className={PHONE_TARGET}
          rows={2}
          maxLength={HR_EMPLOYEE_DOCUMENT_NOTES_MAX}
          value={notes}
          onChange={(ev) => setNotes(ev.target.value)}
          data-testid="hr-doc-notes"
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
          disabled={!canSubmit}
          loading={saveMut.isPending}
          data-testid="hr-doc-save-btn"
        >
          {initial ? t('updateBtn') : t('saveBtn')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={PHONE_TARGET}
          onClick={onCancel}
          data-testid="hr-doc-cancel-btn"
        >
          {t('cancelBtn')}
        </Button>
      </div>
    </form>
  );
}

export function HrEmployeeDocumentsWorkspace({
  employees,
  entities,
  initialSummaryResult = null,
}: {
  employees: readonly HrEmployeeSummary[];
  entities: readonly LegalEntity[];
  initialSummaryResult?: HrEmployeeDocumentChecklistSummaryResult | null;
}) {
  const t = useTranslations('hrEmployees.documents');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  const [legalEntityId, setLegalEntityId] = useState('');
  const [documentKind, setDocumentKind] = useState('');
  const [statusFilter, setStatusFilter] = useState<HrEmployeeDocumentStatus | 'all'>('all');
  const [expiryFilter, setExpiryFilter] = useState<ExpiryFilter>('all');
  const [composerOpen, setComposerOpen] = useState(false);
  const [activeItem, setActiveItem] = useState<HrEmployeeDocumentView | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [summaryResult, setSummaryResult] = useState<HrEmployeeDocumentChecklistSummaryResult | null>(
    initialSummaryResult,
  );

  const listInput = {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(documentKind ? { documentKind: documentKind as HrEmployeeDocumentKind } : {}),
    ...(expiryFilter === 'pending_review'
      ? { status: 'pending_review' as const }
      : statusFilter !== 'all'
        ? { status: statusFilter }
        : { status: 'all' as const }),
    ...(expiryFilter === '30d' || expiryFilter === '60d' ? { expiringWindow: expiryFilter } : {}),
    ...(expiryFilter === 'expired' ? { expiredOnly: true } : {}),
  };

  const listQ = useQuery({
    ...orpc.hr.employeeDocuments.list.queryOptions({ input: listInput }),
    ...ONCE,
    gcTime: 0,
  });

  const checklistQ = useQuery({
    ...orpc.hr.employeeDocuments.checklist.queryOptions({
      input: legalEntityId ? { legalEntityId } : {},
    }),
    ...ONCE,
    gcTime: 0,
  });

  const verifyMut = useMutation({
    mutationFn: ({ documentId, decision }: { documentId: string; decision: 'approve' | 'reject' }) =>
      client.hr.employeeDocuments.verify({ documentId, decision }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await Promise.all([listQ.refetch(), checklistQ.refetch()]);
    },
  });

  const revokeMut = useMutation({
    mutationFn: (documentId: string) => client.hr.employeeDocuments.revoke({ documentId }),
    onSuccess: async () => {
      setConfirmRevokeId(null);
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await Promise.all([listQ.refetch(), checklistQ.refetch()]);
    },
  });

  const summaryMut = useMutation({
    mutationFn: () =>
      client.hr.employeeDocuments.checklistSummary({
        ...(legalEntityId ? { legalEntityId } : {}),
        language: locale === 'en' ? 'en' : 'vi',
      }),
    onSuccess: (res) => setSummaryResult(res),
  });

  const data: HrEmployeeDocumentListResult | undefined = listQ.data;
  const items = data?.items ?? [];
  const counts = data?.counts ?? {
    total: 0,
    valid: 0,
    pendingReview: 0,
    expiring30d: 0,
    expiring60d: 0,
    expired: 0,
    revoked: 0,
  };
  const checklistData: HrEmployeeDocumentChecklistResult | undefined = checklistQ.data;
  const checklistCounts = checklistData?.counts ?? {
    totalEmployees: 0,
    completeEmployees: 0,
    missingAnyEmployees: 0,
    missingTax08Count: 0,
    missingHealthCheckCount: 0,
    missingCccdCount: 0,
    missingDegreeCount: 0,
    pendingReviewCount: 0,
    expiring30dCount: 0,
    expiring60dCount: 0,
    expiredCount: 0,
  };
  const activeEmployees = employees.filter((e) => e.status === 'active');

  return (
    <Card className="mt-6 block space-y-4 p-4" data-testid="hr-employee-documents-workspace">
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
            data-testid="hr-doc-ly-summary-btn"
          >
            {t('lySummaryBtn')}
          </Button>
          {activeEmployees.length > 0 && (
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => {
                setActiveItem(null);
                setComposerOpen((v) => !v);
              }}
              data-testid="hr-doc-add-toggle"
            >
              {composerOpen ? t('closeFormBtn') : t('addBtn')}
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary" data-testid="hr-doc-badge-complete">
          {t('badgeComplete', {
            complete: f.number(checklistCounts.completeEmployees),
            total: f.number(checklistCounts.totalEmployees),
          })}
        </Badge>
        <Badge variant={checklistCounts.missingAnyEmployees > 0 ? 'warning' : 'outline'} data-testid="hr-doc-badge-missing">
          {t('badgeMissing', { count: f.number(checklistCounts.missingAnyEmployees) })}
        </Badge>
        <Badge variant={counts.pendingReview > 0 ? 'warning' : 'outline'} data-testid="hr-doc-badge-pending">
          {t('badgePendingReview', { count: f.number(counts.pendingReview) })}
        </Badge>
        <Badge variant={counts.expiring30d > 0 ? 'warning' : 'outline'} data-testid="hr-doc-badge-exp30">
          {t('badgeExpiring30', { count: f.number(counts.expiring30d) })}
        </Badge>
        <Badge variant={counts.expired > 0 ? 'destructive' : 'outline'} data-testid="hr-doc-badge-expired">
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
          data-testid="hr-doc-filter-all"
        >
          {t('filterAllBtn', { count: f.number(counts.total) })}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={expiryFilter === 'pending_review' ? 'default' : 'outline'}
          aria-pressed={expiryFilter === 'pending_review'}
          className={PHONE_TARGET}
          onClick={() => setExpiryFilter((cur) => (cur === 'pending_review' ? 'all' : 'pending_review'))}
          data-testid="hr-doc-filter-pending"
        >
          {t('filterPendingBtn', { count: f.number(counts.pendingReview) })}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={expiryFilter === '30d' ? 'default' : 'outline'}
          aria-pressed={expiryFilter === '30d'}
          className={PHONE_TARGET}
          onClick={() => setExpiryFilter((cur) => (cur === '30d' ? 'all' : '30d'))}
          data-testid="hr-doc-filter-30d"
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
          data-testid="hr-doc-filter-60d"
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
          data-testid="hr-doc-filter-expired"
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
            data-testid="hr-doc-entity-filter"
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
          aria-label={t('filterKindAria')}
          className={PHONE_TARGET}
          value={documentKind}
          onChange={(ev) => setDocumentKind(ev.target.value)}
          data-testid="hr-doc-kind-filter"
        >
          <NativeSelectOption value="">{t('allKinds')}</NativeSelectOption>
          {HR_EMPLOYEE_DOCUMENT_KINDS.map((kind) => (
            <NativeSelectOption key={kind} value={kind}>
              {t(`kinds.${kind}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label={t('filterStatusAria')}
          className={PHONE_TARGET}
          value={statusFilter}
          onChange={(ev) => setStatusFilter(ev.target.value as HrEmployeeDocumentStatus | 'all')}
          data-testid="hr-doc-status-filter"
        >
          <NativeSelectOption value="all">{t('allStatuses')}</NativeSelectOption>
          {HR_EMPLOYEE_DOCUMENT_STATUSES.map((st) => (
            <NativeSelectOption key={st} value={st}>
              {t(`statuses.${st}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      {summaryMut.error && <ErrorText>{errorMessage(summaryMut.error)}</ErrorText>}

      {summaryResult && (
        <div className="space-y-2 rounded-md border bg-muted/20 p-3 text-sm" data-testid="hr-doc-ly-summary">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={summaryResult.status === 'used' ? 'proposal' : 'outline'}
              data-testid="hr-doc-ai-badge"
            >
              {t(`aiStates.${summaryResult.status}`)}
            </Badge>
          </div>
          <p className="text-xs text-foreground" data-testid="hr-doc-ly-summary-text">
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

      {composerOpen && (
        <DocumentEditorForm
          key={activeItem?.id ?? 'new'}
          employeeOptions={activeEmployees}
          initial={activeItem}
          onDone={async () => {
            setComposerOpen(false);
            setActiveItem(null);
            await Promise.all([listQ.refetch(), checklistQ.refetch()]);
          }}
          onCancel={() => {
            setComposerOpen(false);
            setActiveItem(null);
          }}
        />
      )}

      {(verifyMut.error || revokeMut.error) && (
        <ErrorText>{errorMessage(verifyMut.error ?? revokeMut.error)}</ErrorText>
      )}

      {checklistQ.isError && <LoadError error={checklistQ.error} refetch={checklistQ.refetch} isFetching={checklistQ.isFetching} />}

      {checklistData && checklistData.employees.length > 0 && (
        <div className="space-y-2 rounded-md border p-3" data-testid="hr-doc-checklist-matrix">
          <div className="text-xs font-medium text-foreground">{t('checklistHeading')}</div>
          <Table className="min-w-[540px] text-xs">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('colEmployee')}</TableHead>
                {checklistData.mandatoryKinds.map((kind) => (
                  <TableHead key={kind} scope="col">
                    {t(`kinds.${kind}`)}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {checklistData.employees.slice(0, 20).map((emp) => (
                <TableRow key={emp.employeeId} data-testid="hr-doc-checklist-row">
                  <TableCell className="font-medium text-foreground">{emp.employeeName}</TableCell>
                  {emp.items.map((item) => (
                    <TableCell key={item.documentKind}>
                      <Badge variant={CHECKLIST_BADGE_VARIANT[item.state]}>
                        {t(`checklistStates.${item.state}`)}
                      </Badge>
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {listQ.isPending ? (
        <TableSkeleton columns={5} rows={3} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : items.length === 0 ? (
        <p className="text-sm text-subtle-foreground" data-testid="hr-doc-empty">
          {t('empty')}
        </p>
      ) : (
        <Table className="min-w-[640px] text-xs">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('colEmployee')}</TableHead>
              <TableHead scope="col">{t('colDocument')}</TableHead>
              <TableHead scope="col">{t('colDates')}</TableHead>
              <TableHead scope="col">{t('colStatus')}</TableHead>
              <TableHead scope="col" className="text-right">
                {t('colActions')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((item) => (
              <TableRow key={item.id} data-testid="hr-doc-row">
                <TableCell className="whitespace-normal">
                  <div className="font-medium text-foreground">{item.employeeName}</div>
                  {item.departmentName && <div className="text-xs text-subtle-foreground">{item.departmentName}</div>}
                </TableCell>
                <TableCell className="whitespace-normal">
                  <div className="font-medium text-foreground">{item.title}</div>
                  <div className="text-xs text-subtle-foreground">
                    {t(`kinds.${item.documentKind}`)}
                    {item.issuer ? ` | ${item.issuer}` : ''}
                  </div>
                </TableCell>
                <TableCell className="text-xs text-subtle-foreground tabular-nums">
                  {item.issuedOn && <div>{t('issuedInline', { date: f.date(item.issuedOn) })}</div>}
                  <div>
                    {item.expiresOn
                      ? t('expiresInline', { date: f.date(item.expiresOn) })
                      : t('noExpiryLabel')}
                  </div>
                </TableCell>
                <TableCell>
                  <DocumentExpiryMeta
                    expiryState={item.expiryState}
                    daysRemaining={item.daysRemaining}
                    label={t(`expiryStates.${item.expiryState}`)}
                    overdueText={
                      item.daysRemaining !== null && item.daysRemaining < 0
                        ? t('overdueInline', { days: Math.abs(item.daysRemaining) })
                        : null
                    }
                    dueTodayText={t('dueTodayInline')}
                    daysLeftText={
                      item.daysRemaining !== null && item.daysRemaining > 0
                        ? t('daysLeftInline', { days: item.daysRemaining })
                        : null
                    }
                  />
                </TableCell>
                <TableCell className="text-right">
                  {item.status !== 'revoked' && item.erasedAt === null && (
                    <div className="flex flex-wrap justify-end gap-1.5">
                      {item.status === 'pending_review' && (
                        <>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            className={PHONE_TARGET}
                            loading={verifyMut.isPending && verifyMut.variables?.documentId === item.id}
                            onClick={() => verifyMut.mutate({ documentId: item.id, decision: 'approve' })}
                            data-testid="hr-doc-approve-btn"
                          >
                            {t('approveBtn')}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            className={PHONE_TARGET}
                            loading={verifyMut.isPending && verifyMut.variables?.documentId === item.id}
                            onClick={() => verifyMut.mutate({ documentId: item.id, decision: 'reject' })}
                            data-testid="hr-doc-reject-btn"
                          >
                            {t('rejectBtn')}
                          </Button>
                        </>
                      )}
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className={PHONE_TARGET}
                        onClick={() => {
                          setActiveItem(item);
                          setComposerOpen(true);
                        }}
                        data-testid="hr-doc-edit-btn"
                      >
                        {t('editBtn')}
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
                            data-testid="hr-doc-revoke-confirm"
                          >
                            {t('confirmRevokeBtn')}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            className={PHONE_TARGET}
                            onClick={() => setConfirmRevokeId(null)}
                            data-testid="hr-doc-revoke-cancel"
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
                          data-testid="hr-doc-revoke-btn"
                        >
                          {t('revokeBtn')}
                        </Button>
                      )}
                    </div>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  );
}

export function HrEmployeeDocumentsPanel({
  employeeId,
  active,
}: {
  employeeId: string;
  active: boolean;
}) {
  const t = useTranslations('hrEmployees.documents');
  const f = useFormat();

  const [prevEmpId, setPrevEmpId] = useState(employeeId);
  const [composerOpen, setComposerOpen] = useState(false);
  const [activeItem, setActiveItem] = useState<HrEmployeeDocumentView | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);

  if (prevEmpId !== employeeId) {
    setPrevEmpId(employeeId);
    setComposerOpen(false);
    setActiveItem(null);
    setConfirmRevokeId(null);
  }

  const listQ = useQuery({
    ...orpc.hr.employeeDocuments.list.queryOptions({ input: { employeeId, status: 'all' } }),
    ...ONCE,
    gcTime: 0,
  });

  const checklistQ = useQuery({
    ...orpc.hr.employeeDocuments.checklist.queryOptions({ input: { employeeId } }),
    ...ONCE,
    gcTime: 0,
  });

  const verifyMut = useMutation({
    mutationFn: ({ documentId, decision }: { documentId: string; decision: 'approve' | 'reject' }) =>
      client.hr.employeeDocuments.verify({ documentId, decision }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await Promise.all([listQ.refetch(), checklistQ.refetch()]);
    },
  });

  const revokeMut = useMutation({
    mutationFn: (documentId: string) => client.hr.employeeDocuments.revoke({ documentId }),
    onSuccess: async () => {
      setConfirmRevokeId(null);
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await Promise.all([listQ.refetch(), checklistQ.refetch()]);
    },
  });

  const items = listQ.data?.items ?? [];
  const empChecklist = checklistQ.data?.employees[0]?.items ?? [];

  return (
    <Card className="mt-4 block space-y-4 p-4" data-testid="hr-employee-documents-panel">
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
              setActiveItem(null);
              setComposerOpen((v) => !v);
            }}
            data-testid="hr-emp-doc-add-btn"
          >
            {composerOpen ? t('closeFormBtn') : t('addBtn')}
          </Button>
        )}
      </div>

      {checklistQ.isError && <LoadError error={checklistQ.error} refetch={checklistQ.refetch} isFetching={checklistQ.isFetching} />}

      {empChecklist.length > 0 && (
        <div className="flex flex-wrap gap-2" data-testid="hr-emp-doc-checklist">
          {empChecklist.map((c) => (
            <div key={c.documentKind} className="flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs">
              <span className="text-foreground">{t(`kinds.${c.documentKind}`)}</span>
              <Badge variant={CHECKLIST_BADGE_VARIANT[c.state]}>
                {t(`checklistStates.${c.state}`)}
              </Badge>
            </div>
          ))}
        </div>
      )}

      {composerOpen && (
        <DocumentEditorForm
          key={`${employeeId}-${activeItem?.id ?? 'new'}`}
          fixedEmployeeId={employeeId}
          initial={activeItem}
          onDone={async () => {
            setComposerOpen(false);
            setActiveItem(null);
            await Promise.all([listQ.refetch(), checklistQ.refetch()]);
          }}
          onCancel={() => {
            setComposerOpen(false);
            setActiveItem(null);
          }}
        />
      )}

      {(verifyMut.error || revokeMut.error) && (
        <ErrorText>{errorMessage(verifyMut.error ?? revokeMut.error)}</ErrorText>
      )}

      {listQ.isPending ? (
        <TableSkeleton columns={4} rows={2} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : items.length === 0 ? (
        <p className="text-sm text-subtle-foreground" data-testid="hr-emp-doc-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="space-y-2">
          {items.map((item) => (
            <div
              key={item.id}
              className="flex flex-wrap items-start justify-between gap-2 rounded-md border p-3 text-xs"
              data-testid="hr-emp-doc-row"
            >
              <div className="space-y-1">
                <div className="font-medium text-foreground">{item.title}</div>
                <div className="text-subtle-foreground">
                  {t(`kinds.${item.documentKind}`)}
                  {item.issuer ? ` | ${item.issuer}` : ''}
                </div>
                <div className="text-subtle-foreground tabular-nums">
                  {item.issuedOn && `${t('issuedInline', { date: f.date(item.issuedOn) })} | `}
                  {item.expiresOn
                    ? t('expiresInline', { date: f.date(item.expiresOn) })
                    : t('noExpiryLabel')}
                </div>
                <DocumentExpiryMeta
                  expiryState={item.expiryState}
                  daysRemaining={item.daysRemaining}
                  label={t(`expiryStates.${item.expiryState}`)}
                  overdueText={
                    item.daysRemaining !== null && item.daysRemaining < 0
                      ? t('overdueInline', { days: Math.abs(item.daysRemaining) })
                      : null
                  }
                  dueTodayText={t('dueTodayInline')}
                  daysLeftText={
                    item.daysRemaining !== null && item.daysRemaining > 0
                      ? t('daysLeftInline', { days: item.daysRemaining })
                      : null
                  }
                />
              </div>
              {active && item.status !== 'revoked' && item.erasedAt === null && (
                <div className="flex flex-wrap gap-1.5">
                  {item.status === 'pending_review' && (
                    <>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={verifyMut.isPending && verifyMut.variables?.documentId === item.id}
                        onClick={() => verifyMut.mutate({ documentId: item.id, decision: 'approve' })}
                        data-testid="hr-emp-doc-approve-btn"
                      >
                        {t('approveBtn')}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className={PHONE_TARGET}
                        loading={verifyMut.isPending && verifyMut.variables?.documentId === item.id}
                        onClick={() => verifyMut.mutate({ documentId: item.id, decision: 'reject' })}
                        data-testid="hr-emp-doc-reject-btn"
                      >
                        {t('rejectBtn')}
                      </Button>
                    </>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setActiveItem(item);
                      setComposerOpen(true);
                    }}
                  >
                    {t('editBtn')}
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
                        data-testid="hr-emp-doc-revoke-confirm"
                      >
                        {t('confirmRevokeBtn')}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className={PHONE_TARGET}
                        onClick={() => setConfirmRevokeId(null)}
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
                      data-testid="hr-emp-doc-revoke-btn"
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

export function resolveSelfDocumentIsGlobal(
  isGlobalOrgProp: boolean | undefined,
  mandatoryKinds?: readonly HrEmployeeDocumentKind[],
): boolean | undefined {
  if (isGlobalOrgProp !== undefined) return isGlobalOrgProp;
  if (mandatoryKinds !== undefined) {
    return !mandatoryKinds.includes('tax_commitment_08') && !mandatoryKinds.includes('cccd_id');
  }
  return undefined;
}

export function defaultSelfDocumentKind(
  isGlobalOrg: boolean | undefined,
  mandatoryKinds?: readonly HrEmployeeDocumentKind[],
): HrEmployeeDocumentKind {
  if (isGlobalOrg === false) {
    return 'tax_commitment_08';
  }
  const universal = mandatoryKinds?.find((k) => k !== 'cccd_id' && k !== 'tax_commitment_08');
  return universal ?? 'degree_certificate';
}

export function HrSelfEmployeeDocumentsCard({
  isGlobalOrg: isGlobalOrgProp,
  initialUploadOpen = false,
}: {
  isGlobalOrg?: boolean | undefined;
  initialUploadOpen?: boolean;
} = {}) {
  const t = useTranslations('hrMy.documents');
  const f = useFormat();

  const [filter, setFilter] = useState<'all' | 'valid' | 'pending_review'>('all');
  const [uploadOpen, setUploadOpen] = useState(initialUploadOpen);
  const [selectedDocumentKind, setSelectedDocumentKind] = useState<HrEmployeeDocumentKind | null>(null);
  const [title, setTitle] = useState('');
  const [fileId, setFileId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [issuer, setIssuer] = useState('');
  const [issuedOn, setIssuedOn] = useState('');
  const [expiresOn, setExpiresOn] = useState('');
  const [notes, setNotes] = useState('');

  const listQ = useQuery({
    ...orpc.hr.self.employeeDocuments.list.queryOptions({
      input: filter === 'all' ? {} : { status: filter },
    }),
    ...ONCE,
    gcTime: 0,
  });

  const data: HrSelfEmployeeDocumentListResult | undefined = listQ.data;
  const inferredGlobal = resolveSelfDocumentIsGlobal(isGlobalOrgProp, data?.mandatoryKinds);
  const documentKind = selectedDocumentKind ?? defaultSelfDocumentKind(inferredGlobal, data?.mandatoryKinds);
  const titlePlaceholder = inferredGlobal === false ? t('titlePlaceholder') : t('titlePlaceholderGlobal');
  const lockDocumentKind = () => {
    setSelectedDocumentKind((cur) => cur ?? documentKind);
  };

  const handleFileChange = async (ev: ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    lockDocumentKind();
    setUploadError(null);
    setUploading(true);
    try {
      const uploaded = await uploadFiles([file], 'hr_self_document');
      const stored = uploaded.files[0];
      if (stored) {
        setFileId(stored.fileId);
        if (!title.trim()) {
          setTitle(file.name.slice(0, HR_EMPLOYEE_DOCUMENT_TITLE_MAX));
        }
      }
    } catch (err) {
      setUploadError(errorMessage(err));
    } finally {
      setUploading(false);
    }
  };

  const invalidDates = Boolean(issuedOn && expiresOn && expiresOn < issuedOn);

  const submitMut = useMutation({
    mutationFn: () =>
      client.hr.self.employeeDocuments.submit({
        documentKind,
        title: title.trim(),
        fileId,
        issuer: issuer.trim() ? issuer.trim() : null,
        issuedOn: issuedOn.trim() ? issuedOn.trim() : null,
        expiresOn: expiresOn.trim() ? expiresOn.trim() : null,
        notes: notes.trim() ? notes.trim() : null,
      }),
    onSuccess: async () => {
      setSelectedDocumentKind(null);
      setTitle('');
      setFileId(null);
      setIssuer('');
      setIssuedOn('');
      setExpiresOn('');
      setNotes('');
      setUploadOpen(false);
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await listQ.refetch();
    },
  });

  const items: readonly HrSelfEmployeeDocumentView[] = data?.items ?? [];
  const checklist = data?.checklist ?? [];
  const counts = data?.counts ?? { total: 0, valid: 0, pendingReview: 0, expiringSoon: 0, expired: 0 };

  return (
    <Card className="mt-6 block space-y-3 p-4" data-testid="hr-my-documents">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_TARGET}
          onClick={() => setUploadOpen((v) => !v)}
          data-testid="hr-my-doc-upload-toggle"
        >
          {uploadOpen ? t('closeFormBtn') : t('uploadBtn')}
        </Button>
      </div>

      {checklist.length > 0 && (
        <div className="space-y-1.5" data-testid="hr-my-doc-checklist">
          <p className="text-xs font-medium text-subtle-foreground">{t('checklistHeading')}</p>
          <div className="flex flex-wrap gap-2">
            {checklist.map((item) => (
              <div key={item.documentKind} className="flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs">
                <span className="text-foreground">{t(`kinds.${item.documentKind}`)}</span>
                <Badge variant={CHECKLIST_BADGE_VARIANT[item.state]}>
                  {t(`checklistStates.${item.state}`)}
                </Badge>
              </div>
            ))}
          </div>
        </div>
      )}

      {uploadOpen && (
        <form
          className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-2"
          onSubmit={(ev) => {
            ev.preventDefault();
            if (!title.trim() || invalidDates || uploading || submitMut.isPending) return;
            submitMut.mutate();
          }}
          data-testid="hr-my-doc-form"
        >
          <div className="space-y-1">
            <Label htmlFor="hr-my-doc-kind">{t('kindLabel')}</Label>
            <NativeSelect
              id="hr-my-doc-kind"
              className={PHONE_TARGET}
              value={documentKind}
              onChange={(ev) => setSelectedDocumentKind(ev.target.value as HrEmployeeDocumentKind)}
              data-testid="hr-my-doc-kind"
            >
              {HR_EMPLOYEE_DOCUMENT_KINDS.map((kind) => (
                <NativeSelectOption key={kind} value={kind}>
                  {t(`kinds.${kind}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-my-doc-title">{t('titleLabel')}</Label>
            <Input
              id="hr-my-doc-title"
              className={PHONE_TARGET}
              value={title}
              maxLength={HR_EMPLOYEE_DOCUMENT_TITLE_MAX}
              placeholder={titlePlaceholder}
              onChange={(ev) => {
                lockDocumentKind();
                setTitle(ev.target.value);
              }}
              data-testid="hr-my-doc-title"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-my-doc-file">{t('fileLabel')}</Label>
            <Input
              id="hr-my-doc-file"
              type="file"
              className={PHONE_TARGET}
              onChange={handleFileChange}
              data-testid="hr-my-doc-file"
            />
            {uploading && <p className="text-xs text-subtle-foreground">{t('uploadingFile')}</p>}
            {fileId && <p className="text-xs text-subtle-foreground">{t('fileAttached', { id: fileId.slice(0, 8) })}</p>}
            {uploadError && <ErrorText>{uploadError}</ErrorText>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-my-doc-issuer">{t('issuerLabel')}</Label>
            <Input
              id="hr-my-doc-issuer"
              className={PHONE_TARGET}
              value={issuer}
              maxLength={HR_EMPLOYEE_DOCUMENT_ISSUER_MAX}
              onChange={(ev) => {
                lockDocumentKind();
                setIssuer(ev.target.value);
              }}
              data-testid="hr-my-doc-issuer"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-my-doc-issued">{t('issuedOnLabel')}</Label>
            <Input
              id="hr-my-doc-issued"
              type="date"
              className={PHONE_TARGET}
              value={issuedOn}
              onChange={(ev) => {
                lockDocumentKind();
                setIssuedOn(ev.target.value);
              }}
              data-testid="hr-my-doc-issued"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-my-doc-expires">{t('expiresOnLabel')}</Label>
            <Input
              id="hr-my-doc-expires"
              type="date"
              className={PHONE_TARGET}
              value={expiresOn}
              onChange={(ev) => {
                lockDocumentKind();
                setExpiresOn(ev.target.value);
              }}
              data-testid="hr-my-doc-expires"
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="hr-my-doc-notes">{t('notesLabel')}</Label>
            <Textarea
              id="hr-my-doc-notes"
              className={PHONE_TARGET}
              rows={2}
              maxLength={HR_EMPLOYEE_DOCUMENT_NOTES_MAX}
              value={notes}
              onChange={(ev) => {
                lockDocumentKind();
                setNotes(ev.target.value);
              }}
              data-testid="hr-my-doc-notes"
            />
          </div>
          {submitMut.error && (
            <div className="sm:col-span-2">
              <ErrorText>{errorMessage(submitMut.error)}</ErrorText>
            </div>
          )}
          <div className="sm:col-span-2">
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              disabled={!title.trim() || invalidDates || uploading}
              loading={submitMut.isPending}
              data-testid="hr-my-doc-submit-btn"
            >
              {submitMut.isPending ? t('submittingBtn') : t('submitBtn')}
            </Button>
          </div>
        </form>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="xs"
          variant={filter === 'all' ? 'default' : 'outline'}
          aria-pressed={filter === 'all'}
          className={PHONE_TARGET}
          onClick={() => setFilter('all')}
          data-testid="hr-my-doc-filter-all"
        >
          {t('filterAllBtn', { count: f.number(counts.total) })}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={filter === 'valid' ? 'default' : 'outline'}
          aria-pressed={filter === 'valid'}
          className={PHONE_TARGET}
          onClick={() => setFilter((cur) => (cur === 'valid' ? 'all' : 'valid'))}
          data-testid="hr-my-doc-filter-valid"
        >
          {t('filterValidBtn', { count: f.number(counts.valid) })}
        </Button>
        <Button
          type="button"
          size="xs"
          variant={filter === 'pending_review' ? 'default' : 'outline'}
          aria-pressed={filter === 'pending_review'}
          className={PHONE_TARGET}
          onClick={() => setFilter((cur) => (cur === 'pending_review' ? 'all' : 'pending_review'))}
          data-testid="hr-my-doc-filter-pending"
        >
          {t('filterPendingBtn', { count: f.number(counts.pendingReview) })}
        </Button>
      </div>

      {listQ.isPending ? (
        <TableSkeleton columns={3} rows={2} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : items.length === 0 ? (
        <p className="text-sm text-subtle-foreground" data-testid="hr-my-documents-empty">
          {t('empty')}
        </p>
      ) : (
        <Table className="min-w-[480px] text-xs">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('colDocument')}</TableHead>
              <TableHead scope="col">{t('colDates')}</TableHead>
              <TableHead scope="col">{t('colStatus')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((item) => (
              <TableRow key={item.id} data-testid="hr-my-doc-row">
                <TableCell className="whitespace-normal">
                  <div className="font-medium text-foreground">{item.title}</div>
                  <div className="text-xs text-subtle-foreground">
                    {t(`kinds.${item.documentKind}`)}
                    {item.issuer ? ` | ${item.issuer}` : ''}
                  </div>
                </TableCell>
                <TableCell className="text-xs text-subtle-foreground tabular-nums">
                  {item.issuedOn && <div>{t('issuedInline', { date: f.date(item.issuedOn) })}</div>}
                  <div>
                    {item.expiresOn
                      ? t('expiresInline', { date: f.date(item.expiresOn) })
                      : t('noExpiryLabel')}
                  </div>
                </TableCell>
                <TableCell>
                  <DocumentExpiryMeta
                    expiryState={item.expiryState}
                    daysRemaining={item.daysRemaining}
                    label={t(`expiryStates.${item.expiryState}`)}
                    overdueText={
                      item.daysRemaining !== null && item.daysRemaining < 0
                        ? t('overdueInline', { days: Math.abs(item.daysRemaining) })
                        : null
                    }
                    dueTodayText={t('dueTodayInline')}
                    daysLeftText={
                      item.daysRemaining !== null && item.daysRemaining > 0
                        ? t('daysLeftInline', { days: item.daysRemaining })
                        : null
                    }
                  />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  );
}
