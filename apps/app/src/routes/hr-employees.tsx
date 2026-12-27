// SPDX-License-Identifier: AGPL-3.0-only
// "Nhân viên", the first screen of the HR app (#2530, payroll plan 6.1): the people payroll is run for, each with the terms in force (contract type, region, base wage), their
// dependents and, for the one person opened, the identity number and the bank account number, which are sealed under the person's own key and opened only here. Owners and admins
// only: the server, the database's policies and the menu all say so. Every read of this data is a sensitive query that leaves an audit row first, so the screen asks once and
// never refetches by itself (no refetch on focus, no polling).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import { startTransition, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_DEPARTMENT_CODE_MAX,
  HR_DEPARTMENT_NAME_MAX,
  HR_EMPLOYEE_MISSING_FILTERS,
  HR_EMPLOYEE_ONBOARDING_FILTERS,
  HR_JOB_TITLE_MAX,
  HR_LEAVE_REQUEST_STATUSES,
  HR_PAY_FUNCTIONS,
  vietnamToday,
  type HrContractRenewalMode,
  type HrDepartmentView,
  type HrEmployeeMissingFilter,
  type HrEmployeeOnboardingFilter,
  type HrEmployeeSummary,
  type HrLeaveRequestStatus,
  type HrLeaveRequestView,
  type HrPayFunction,
  type HrPreboardingInviteCreated,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { BankSelect } from '../components/bank-select.tsx';
import { HrApprovalPeekSheet } from '../components/hr-approval-peek.tsx';
import { HrEmployeeBulkModal } from '../components/hr-employee-bulk-modal.tsx';
import { HrIdOcrAutofill } from '../components/hr-id-ocr-autofill.tsx';
import { HrContractRenewalDrawer } from '../components/hr-contract-renewal-drawer.tsx';
import { HrContractLifecyclePanel } from '../components/hr-contract-lifecycle-panel.tsx';
import { HrOffboardingPackCard } from '../components/hr/HrOffboardingPackCard.tsx';
import { HrContractConversionHubPanel } from '../components/hr/HrContractConversionHubPanel.tsx';
import { HrProbationQueuePanel } from '../components/hr-probation-queue-panel.tsx';
import { HrOffboardingHubPanel } from '../components/hr/HrOffboardingHubPanel.tsx';
import { HrOkrPanel } from '../components/hr-okr-panel.tsx';
import { HrOneOnOnePanel, HrPulseAdminPanel } from '../components/hr-stage8d-panels.tsx';
import { HrAssetsLedgerPanel } from '../components/hr-stage6c-panels.tsx';
import { HrCertificatesWorkspace } from '../components/hr-certificates-panels.tsx';
import { HrEmployeeDocumentsWorkspace } from '../components/hr-employee-documents-panels.tsx';
import { HrRecognitionDisciplineWorkspace } from '../components/hr-recognition-discipline-panels.tsx';
import { HrAppraisalCyclesPanel } from '../components/hr-appraisal-panels.tsx';
import { HrActionFeedPanel } from '../components/hr-action-feed-panel.tsx';
import { HrChatSettingsPanel } from '../components/hr-chat-settings-panel.tsx';
import { HrOnboardingReviewQueue, HrOvertimeReviewQueue } from '../components/hr-stage5b-queues.tsx';
import { DependentRequestQueue } from '../components/hr-dependents-cards.tsx';
import { HrStage6bApprovalQueues } from '../components/hr-stage6b-cards.tsx';
import { HrSalesCommissionWorkbench } from '../components/hr-sales-commission-workbench.tsx';
import { HrStage11cAdminQueues } from '../components/hr-stage11c-cards.tsx';
import { HrTeamDirectoryWorkspace, HrTeammateOverlapAlert } from '../components/hr-team-directory-panel.tsx';
import { useSignAppEnabled } from '../components/quote-sign-handoff.tsx';
import { DateInput, hasInvalidDate } from '../components/date-input.tsx';
import {
  handleOptimisticQueueError,
  isSameOrgContext,
  prepareOptimisticQueueMutation,
  useMountedRef,
} from '../components/hr/hr-optimistic-queue.ts';
import {
  HrDataTableSkeleton,
  QueueCardsSkeleton,
} from '../components/hr/hr-skeletons.tsx';
import { HrJobPayChangeQueue } from '../components/hr/hr-job-pay-change-actions.tsx';
import { scrollAndHighlightTarget } from '../components/hr/hr-scroll-arrival.ts';
import {
  ContractAlertBadges,
  Detail,
  EditForm,
  HR_NUM_CELL as NUM,
  HR_ONCE as ONCE,
  HR_PHONE_SELECT_TARGET as PHONE_SELECT_TARGET,
  HR_PHONE_TARGET as PHONE_TARGET,
  HrEmployeePeekSheet,
  TermsFields,
  applyDepartmentDefaultPayFunction,
  blankEditDraft,
  blankTerms,
  buildEditPayload,
  buildEmploymentPayload,
  clearEditingDepartmentOnComplete,
  decodeBase64Bytes,
  filterDepartmentsForEntity,
  formatDepartmentFilterOptionLabel,
  formatPaySummary,
  globalBankCodeOk,
  globalTaxCodeOk,
  hasEditEmployeeChanges,
  idNumberOk,
  memberOptionLabel,
  previewContractCheck,
  refreshHrEmployees as refresh,
  resolveVisibleDepartmentFilter,
  scheduledHoursOk,
  termsValid,
  triggerContractPdfDownload,
  workPermitNumberOk,
  type DepartmentEditDraft,
  type EditEmployeeDraft,
  type EmployeePeekQuickTab,
  type OrgMemberOption,
  type TermsState,
} from '../components/hr/hr-employee-peek-sheet.tsx';
import { DataTable, Empty, ErrorText, fieldControl, FieldError, focusFirstInvalid, LoadError, MoneyText, PageCanvas, PageHeader, useFieldErrors } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import type { Locale } from '../i18n/locale.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useHrCurrency } from '../lib/hr-currency.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { scrollBehavior } from '../lib/media.ts';
import { messengerObjectThreadPath } from '../lib/messenger.ts';
import { useListPeekNav, isInteractiveRowTarget } from '../lib/list-peek-nav.ts';
import { toast } from '../lib/toast.ts';

export {
  Detail,
  EditForm,
  TermsFields,
  applyDepartmentDefaultPayFunction,
  blankEditDraft,
  blankTerms,
  buildEditPayload,
  buildEmploymentPayload,
  clearEditingDepartmentOnComplete,
  decodeBase64Bytes,
  filterDepartmentsForEntity,
  formatDepartmentFilterOptionLabel,
  globalTaxCodeOk,
  hasEditEmployeeChanges,
  idNumberOk,
  previewContractCheck,
  resolveVisibleDepartmentFilter,
  scheduledHoursOk,
  termsValid,
  triggerContractPdfDownload,
  workPermitNumberOk,
  type DepartmentEditDraft,
  type EditEmployeeDraft,
  type EmployeePeekQuickTab,
  type OrgMemberOption,
  type TermsState,
};

const deptCodeOk = (code: string): boolean => code.trim() === '' || /^[A-Za-z0-9._-]+$/.test(code.trim());

function DepartmentManagerSelect({
  department,
  members,
}: {
  department: HrDepartmentView;
  members: readonly OrgMemberOption[];
}) {
  const t = useTranslations('hrEmployees');
  const linkable = members.filter((m) => m.role !== 'viewer');
  const setManager = useMutation({
    mutationFn: (managerUserId: string | null) =>
      client.hr.departments.setManager({ departmentId: department.id, managerUserId }),
    onSuccess: async () => {
      await refresh();
      toast(t('toast.departmentManagerUpdated'));
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });
  return (
    <div className="space-y-1 sm:col-span-3">
      <Label htmlFor="hr-dept-edit-manager">{t('departments.manager')}</Label>
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          id="hr-dept-edit-manager"
          className={PHONE_SELECT_TARGET}
          value={department.managerUserId ?? ''}
          disabled={setManager.isPending}
          onChange={(e) => setManager.mutate(e.target.value || null)}
          data-testid="hr-dept-edit-manager"
        >
          <NativeSelectOption value="">{t('departments.noManager')}</NativeSelectOption>
          {department.managerUserId && !linkable.some((m) => m.userId === department.managerUserId) && (
            <NativeSelectOption value={department.managerUserId} disabled>
              {department.managerName ?? department.managerUserId}
            </NativeSelectOption>
          )}
          {linkable.map((m) => (
            <NativeSelectOption key={m.userId} value={m.userId}>
              {memberOptionLabel(m)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        {setManager.error && <ErrorText>{errorMessage(setManager.error)}</ErrorText>}
      </div>
    </div>
  );
}

export function DepartmentsSection({
  departments,
  entities,
  members = [],
  showArchived,
  onShowArchivedChange,
  loading = false,
  error = null,
}: {
  departments: readonly HrDepartmentView[];
  entities?: readonly LegalEntity[];
  members?: readonly OrgMemberOption[];
  showArchived: boolean;
  onShowArchivedChange: (next: boolean) => void;
  loading?: boolean;
  error?: unknown;
}) {
  const t = useTranslations('hrEmployees');
  const f = useFormat();
  const entityList = entities ?? [];
  const defaultEntityId = entityList.find((x) => x.isDefault)?.id ?? entityList[0]?.id ?? '';
  const entityNameById = new Map(entityList.map((e) => [e.id, e.name]));
  const [adding, setAdding] = useState(false);
  const [newLegalEntityId, setNewLegalEntityId] = useState('');
  const [newName, setNewName] = useState('');
  const [newCode, setNewCode] = useState('');
  const [newPayFunction, setNewPayFunction] = useState<HrPayFunction>('admin');
  const targetNewEntityId = newLegalEntityId || defaultEntityId;
  const [editing, setEditing] = useState<DepartmentEditDraft | null>(null);

  const createDept = useMutation({
    mutationFn: () =>
      client.hr.departments.add({
        ...(targetNewEntityId ? { legalEntityId: targetNewEntityId } : {}),
        name: newName.trim(),
        ...(newCode.trim() ? { code: newCode.trim() } : {}),
        payFunction: newPayFunction,
      }),
    onSuccess: async () => {
      await refresh();
      setAdding(false);
      setNewLegalEntityId('');
      setNewName('');
      setNewCode('');
      setNewPayFunction('admin');
      toast(t('toast.departmentAdded'));
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const updateDept = useMutation({
    mutationFn: (draft: DepartmentEditDraft) => {
      const trimmedName = draft.name.trim();
      const trimmedCode = draft.code.trim();
      return client.hr.departments.edit({
        departmentId: draft.id,
        ...(trimmedName !== draft.origName ? { name: trimmedName } : {}),
        ...(trimmedCode !== draft.origCode ? { code: trimmedCode === '' ? null : trimmedCode } : {}),
        ...(draft.payFunction !== draft.origPayFunction ? { payFunction: draft.payFunction } : {}),
      });
    },
    onSuccess: async (_data, draft) => {
      await refresh();
      setEditing((current) => clearEditingDepartmentOnComplete(current, draft.id));
      toast(t('toast.departmentUpdated'));
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const archiveDept = useMutation({
    mutationFn: (departmentId: string) => client.hr.departments.archive({ departmentId }),
    onSuccess: async (_data, departmentId) => {
      await refresh();
      setEditing((current) => clearEditingDepartmentOnComplete(current, departmentId));
      toast(t('toast.departmentArchived'));
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const editChanged =
    editing !== null &&
    (editing.name.trim() !== editing.origName ||
      editing.code.trim() !== editing.origCode ||
      editing.payFunction !== editing.origPayFunction);

  return (
    <Card className="mb-6 block p-4" data-testid="hr-departments-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('departments.title')}</h2>
          <p className="text-xs text-muted-foreground">{t('departments.subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-h-11 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            <Checkbox
              checked={showArchived}
              onCheckedChange={(checked) => onShowArchivedChange(Boolean(checked))}
              data-testid="hr-departments-show-archived"
            />
            {t('departments.showArchived')}
          </label>
          <Button
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            disabled={adding}
            onClick={() => {
              if (!updateDept.isPending) updateDept.reset();
              setEditing(null);
              setAdding(true);
            }}
            data-testid="hr-department-new"
          >
            {t('departments.new')}
          </Button>
        </div>
      </div>

      {adding && (
        <div className="mt-4 grid gap-3 rounded-md bg-muted/30 p-3 sm:grid-cols-3" data-testid="hr-department-add-form">
          {entityList.length > 1 && (
            <div className="space-y-1">
              <Label htmlFor="hr-dept-add-legal-entity">{t('legalEntity')}</Label>
              <NativeSelect
                id="hr-dept-add-legal-entity"
                value={targetNewEntityId}
                onChange={(e) => setNewLegalEntityId(e.target.value)}
                data-testid="hr-dept-add-legal-entity"
              >
                {entityList.map((entity) => (
                  <NativeSelectOption key={entity.id} value={entity.id}>
                    {entity.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="hr-dept-add-name">{t('departments.name')}</Label>
            <Input
              id="hr-dept-add-name"
              value={newName}
              maxLength={HR_DEPARTMENT_NAME_MAX}
              onChange={(e) => setNewName(e.target.value)}
              data-testid="hr-dept-add-name"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dept-add-code">{t('departments.code')}</Label>
            <Input
              id="hr-dept-add-code"
              value={newCode}
              maxLength={HR_DEPARTMENT_CODE_MAX}
              onChange={(e) => setNewCode(e.target.value)}
              data-testid="hr-dept-add-code"
            />
            <p className="text-xs text-muted-foreground">{t('departments.codeHint')}</p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dept-add-function">{t('departments.defaultPayFunction')}</Label>
            <NativeSelect
              id="hr-dept-add-function"
              value={newPayFunction}
              onChange={(e) => setNewPayFunction(e.target.value as HrPayFunction)}
              data-testid="hr-dept-add-pay-function"
            >
              {HR_PAY_FUNCTIONS.map((k) => (
                <NativeSelectOption key={k} value={k}>
                  {t(`payFunctions.${k}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {createDept.error && (
            <div className="sm:col-span-3">
              <ErrorText>{errorMessage(createDept.error)}</ErrorText>
            </div>
          )}
          <div className="flex flex-wrap gap-2 sm:col-span-3">
            <Button
              size="sm"
              className={PHONE_TARGET}
              loading={createDept.isPending}
              disabled={newName.trim() === '' || !deptCodeOk(newCode)}
              onClick={() => createDept.mutate()}
              data-testid="hr-dept-add-save"
            >
              {t('save')}
            </Button>
            <Button size="sm" variant="ghost" className={PHONE_TARGET} onClick={() => setAdding(false)}>
              {t('cancel')}
            </Button>
          </div>
        </div>
      )}

      {editing && (
        <div className="mt-4 grid gap-3 rounded-md bg-muted/30 p-3 sm:grid-cols-3" data-testid="hr-department-edit-form">
          <div className="space-y-1">
            <Label htmlFor="hr-dept-edit-name">{t('departments.name')}</Label>
            <Input
              id="hr-dept-edit-name"
              value={editing.name}
              maxLength={HR_DEPARTMENT_NAME_MAX}
              onChange={(e) => setEditing((cur) => (cur ? { ...cur, name: e.target.value } : null))}
              data-testid="hr-dept-edit-name"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dept-edit-code">{t('departments.code')}</Label>
            <Input
              id="hr-dept-edit-code"
              value={editing.code}
              maxLength={HR_DEPARTMENT_CODE_MAX}
              onChange={(e) => setEditing((cur) => (cur ? { ...cur, code: e.target.value } : null))}
              data-testid="hr-dept-edit-code"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dept-edit-function">{t('departments.defaultPayFunction')}</Label>
            <NativeSelect
              id="hr-dept-edit-function"
              value={editing.payFunction}
              onChange={(e) => setEditing((cur) => (cur ? { ...cur, payFunction: e.target.value as HrPayFunction } : null))}
              data-testid="hr-dept-edit-pay-function"
            >
              {HR_PAY_FUNCTIONS.map((k) => (
                <NativeSelectOption key={k} value={k}>
                  {t(`payFunctions.${k}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {members.length > 0 && (() => {
            const currentDept = departments.find((d) => d.id === editing.id);
            return currentDept ? <DepartmentManagerSelect department={currentDept} members={members} /> : null;
          })()}
          {updateDept.error !== null && updateDept.error !== undefined && updateDept.variables?.id === editing.id && (
            <div className="sm:col-span-3">
              <ErrorText>{errorMessage(updateDept.error)}</ErrorText>
            </div>
          )}
          <div className="flex flex-wrap gap-2 sm:col-span-3">
            <Button
              size="sm"
              className={PHONE_TARGET}
              loading={updateDept.isPending && updateDept.variables?.id === editing.id}
              disabled={editing.name.trim() === '' || !deptCodeOk(editing.code) || !editChanged || updateDept.isPending}
              onClick={() => updateDept.mutate(editing)}
              data-testid="hr-dept-edit-save"
            >
              {t('save')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => {
                if (!updateDept.isPending) updateDept.reset();
                setEditing(null);
              }}
            >
              {t('cancel')}
            </Button>
          </div>
        </div>
      )}

      {(!editing || updateDept.variables?.id !== editing.id) && updateDept.error !== null && updateDept.error !== undefined && (
        <ErrorText>{errorMessage(updateDept.error)}</ErrorText>
      )}
      {archiveDept.error && <ErrorText>{errorMessage(archiveDept.error)}</ErrorText>}

      {loading ? (
        <div className="mt-3">
          <HrDataTableSkeleton columns={5} rows={3} testId="hr-departments-skeleton" />
        </div>
      ) : error ? (
        <div className="mt-3">
          <ErrorText>{errorMessage(error)}</ErrorText>
        </div>
      ) : departments.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="hr-departments-empty">
          {t('departments.emptyHint')}
        </p>
      ) : (
        <div className="mt-3">
          <DataTable
            stacked
            head={[
              t('departments.name'),
              t('departments.defaultPayFunction'),
              t('departments.activeEmployees'),
              t('departments.activeBaseWageTotal'),
              '',
            ]}
            numeric={[2, 3]}
          >
            {departments.map((d) => (
              <TableRow key={d.id} data-testid="hr-department-row">
                <TableCell data-label={t('departments.name')}>
                  <span className="font-medium text-foreground">{d.name}</span>
                  {entityList.length > 1 && entityNameById.has(d.legalEntityId) && (
                    <Badge className="ml-2" variant="outline">
                      {entityNameById.get(d.legalEntityId)}
                    </Badge>
                  )}
                  {d.code && (
                    <Badge className="ml-2" variant="outline">
                      {d.code}
                    </Badge>
                  )}
                  {d.managerName && (
                    <Badge className="ml-2" variant="secondary" data-testid="hr-department-manager-badge">
                      {d.managerName}
                    </Badge>
                  )}
                  {d.archivedAt !== null && (
                    <Badge className="ml-2" variant="secondary">
                      {t('departments.archivedBadge')}
                    </Badge>
                  )}
                </TableCell>
                <TableCell data-label={t('departments.defaultPayFunction')}>{t(`payFunctions.${d.payFunction}`)}</TableCell>
                <TableCell data-label={t('departments.activeEmployees')} className={NUM} data-testid="hr-department-headcount">
                  {d.activeEmployees}
                </TableCell>
                <TableCell data-label={t('departments.activeBaseWageTotal')} className={NUM} data-testid="hr-department-wage-total">
                  {f.money(d.activeBaseWageTotal)}
                </TableCell>
                <TableCell className="text-right">
                  {d.archivedAt === null && (
                    <div className="flex justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        className={PHONE_TARGET}
                        disabled={archiveDept.isPending && archiveDept.variables === d.id}
                        onClick={() => {
                          if (!updateDept.isPending) updateDept.reset();
                          setAdding(false);
                          setEditing({
                            id: d.id,
                            origName: d.name,
                            origCode: d.code ?? '',
                            origPayFunction: d.payFunction,
                            name: d.name,
                            code: d.code ?? '',
                            payFunction: d.payFunction,
                          });
                        }}
                        data-testid="hr-department-edit"
                      >
                        {t('departments.edit')}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className={PHONE_TARGET}
                        disabled={updateDept.isPending && updateDept.variables?.id === d.id}
                        loading={archiveDept.isPending && archiveDept.variables === d.id}
                        onClick={() => archiveDept.mutate(d.id)}
                        data-testid="hr-department-archive"
                      >
                        {t('departments.archive')}
                      </Button>
                    </div>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        </div>
      )}
    </Card>
  );
}



export function AddForm({
  onClose,
  onSaved,
  departments,
  entities,
  members = [],
  linkedUserIds,
  memberLinksLoaded = true,
  initialMember = null,
  inSheet = false,
  nameInputRef,
  isGlobalOrg = false,
  orgSlug = '',
}: {
  onClose: () => void;
  onSaved?: (() => void) | undefined;
  departments?: readonly HrDepartmentView[] | undefined;
  entities?: readonly LegalEntity[] | undefined;
  members?: readonly OrgMemberOption[] | undefined;
  linkedUserIds?: ReadonlySet<string> | undefined;
  memberLinksLoaded?: boolean | undefined;
  initialMember?: OrgMemberOption | null | undefined;
  inSheet?: boolean | undefined;
  nameInputRef?: Ref<HTMLInputElement> | undefined;
  isGlobalOrg?: boolean | undefined;
  orgSlug?: string | undefined;
}) {
  const t = useTranslations('hrEmployees');
  const deptQuery = useQuery({
    ...orpc.hr.departments.list.queryOptions({ input: { includeArchived: false } }),
    ...ONCE,
    enabled: departments === undefined,
  });
  const entitiesQuery = useQuery({
    ...orpc.legalEntities.list.queryOptions(),
    ...ONCE,
    enabled: entities === undefined,
  });
  const entityList = entities ?? entitiesQuery.data ?? [];
  const defaultEntityId = entityList.find((x) => x.isDefault)?.id ?? entityList[0]?.id ?? '';
  const selectableMembers = memberLinksLoaded
    ? members.filter((m) => m.role !== 'viewer' && !linkedUserIds?.has(m.userId))
    : [];
  const memberOptions =
    initialMember &&
    initialMember.role !== 'viewer' &&
    !(memberLinksLoaded && linkedUserIds?.has(initialMember.userId)) &&
    !selectableMembers.some((m) => m.userId === initialMember.userId)
      ? [initialMember, ...selectableMembers]
      : selectableMembers;
  const initialAutoName = initialMember?.displayName?.trim() ?? '';
  const [linkedUserId, setLinkedUserId] = useState(initialMember?.userId ?? '');
  const [autoFilledMemberName, setAutoFilledMemberName] = useState(initialAutoName);
  const effectiveLinkedUserId =
    linkedUserId && memberOptions.some((m) => m.userId === linkedUserId) ? linkedUserId : '';
  const [legalEntityId, setLegalEntityId] = useState('');
  const targetEntityId = legalEntityId || defaultEntityId;
  const entityDepartments = filterDepartmentsForEntity(departments ?? deptQuery.data ?? [], targetEntityId || null);
  const [name, setName] = useState(initialAutoName);
  const [departmentId, setDepartmentId] = useState('');
  const [jobTitle, setJobTitle] = useState('');
  const [payFunctionManual, setPayFunctionManual] = useState(false);
  const [address, setAddress] = useState('');
  const [identity, setIdentity] = useState('');
  const [account, setAccount] = useState('');
  const [bank, setBank] = useState('');
  const [birth, setBirth] = useState('');
  const [tax, setTax] = useState('');
  const [insurance, setInsurance] = useState('');
  const [isForeign, setIsForeign] = useState(false);
  const [workPermitExempt, setWorkPermitExempt] = useState(false);
  const [workPermitNumber, setWorkPermitNumber] = useState('');
  const [workPermitExpiresOn, setWorkPermitExpiresOn] = useState('');
  const [terms, setTerms] = useState(blankTerms);
  const addFormCurrency = useHrCurrency();
  const addFormLocale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const [moreOpen, setMoreOpen] = useState(false);
  const moreDetailsRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [createdEmployee, setCreatedEmployee] = useState<{ id: string; name: string } | null>(null);
  const [createdInvite, setCreatedInvite] = useState<HrPreboardingInviteCreated | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);

  const mountedRef = useRef(true);
  const orgSlugRef = useRef(orgSlug);
  orgSlugRef.current = orgSlug;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const captureAddScope = () => ({
    orgSlug: orgSlugRef.current,
    currentOrg: getCurrentOrg(),
  });
  const isSameAddOrg = (scope: { orgSlug: string; currentOrg: string | null } | undefined) =>
    scope !== undefined && orgSlugRef.current === scope.orgSlug && getCurrentOrg() === scope.currentOrg;
  const isSameAddScope = (scope: { orgSlug: string; currentOrg: string | null } | undefined) =>
    mountedRef.current && isSameAddOrg(scope);

  // Never persist raw self-onboarding tokens to storage; clear in-memory state on org switch or unmount.
  useEffect(() => {
    setCreatedEmployee(null);
    setCreatedInvite(null);
    setCopiedLink(false);
    return () => {
      setCreatedEmployee(null);
      setCreatedInvite(null);
      setCopiedLink(false);
    };
  }, [orgSlug]);

  const contractErrors = previewContractCheck(terms, addFormCurrency, addFormLocale).filter((item) => item.severity === 'error');
  const fields = useFieldErrors<'taxCode' | 'bankCode' | 'insuranceNumber' | 'workPermitNumber'>((field) => {
    if (field === 'taxCode') {
      return (isGlobalOrg ? globalTaxCodeOk(tax) : idNumberOk(tax))
        ? null
        : isGlobalOrg
          ? t('taxCodeGlobalInvalid')
          : t('taxCodeInvalid');
    }
    if (field === 'bankCode') return !isGlobalOrg || globalBankCodeOk(bank) ? null : t('bankCodeGlobalInvalid');
    if (field === 'insuranceNumber') return isGlobalOrg || idNumberOk(insurance) ? null : t('insuranceNumberInvalid');
    return !isForeign || workPermitExempt || workPermitNumberOk(workPermitNumber) ? null : t('workPermitNumberInvalid');
  });
  const handleLinkedMemberChange = (nextUserId: string) => {
    setLinkedUserId(nextUserId);
    const picked = memberOptions.find((m) => m.userId === nextUserId);
    const nextAutoName = picked?.displayName?.trim() ?? '';
    const trimmedCurrent = name.trim();
    if (trimmedCurrent === '' || (autoFilledMemberName !== '' && trimmedCurrent === autoFilledMemberName)) {
      setName(nextAutoName);
    }
    setAutoFilledMemberName(nextAutoName);
  };
  const createLink = useMutation({
    onMutate: () => captureAddScope(),
    mutationFn: (employeeId: string) =>
      client.hr.preboarding.create({
        employeeId,
        inviteKind: 'employee_self_onboarding',
      }),
    onSuccess: async (created, _vars, scope) => {
      if (!isSameAddScope(scope)) return;
      setCreatedInvite(created);
      setCopiedLink(false);
      await refresh();
      if (!isSameAddScope(scope)) return;
      toast(t('quickAdd.linkCreatedToast', { name: createdEmployee?.name ?? name.trim() }));
    },
    onError: (err, _vars, scope) => {
      if (!isSameAddScope(scope)) return;
      toast(errorMessage(err), 'error');
    },
  });
  const save = useMutation({
    onMutate: () => captureAddScope(),
    mutationFn: (_mode?: 'save' | 'save_and_link') =>
      client.hr.payroll.employees.add({
        displayName: name.trim(),
        ...(effectiveLinkedUserId ? { userId: effectiveLinkedUserId } : {}),
        ...(targetEntityId ? { legalEntityId: targetEntityId } : {}),
        ...(departmentId ? { departmentId } : {}),
        ...(jobTitle.trim() ? { jobTitle: jobTitle.trim() } : {}),
        ...(address.trim() ? { address: address.trim() } : {}),
        ...(identity.trim() ? { identityNumber: identity.trim() } : {}),
        ...(account.trim() ? { accountNumber: account.trim() } : {}),
        ...(bank.trim() ? { bankCode: bank.trim().toUpperCase() } : {}),
        ...(birth ? { birthDate: birth } : {}),
        ...(tax.trim() ? { taxCode: tax.trim() } : {}),
        ...(!isGlobalOrg && insurance.trim() ? { insuranceNumber: insurance.trim() } : {}),
        isForeign,
        workPermitExempt: isForeign ? workPermitExempt : false,
        ...(isForeign && !workPermitExempt && workPermitNumber.trim() ? { workPermitNumber: workPermitNumber.trim() } : {}),
        ...(isForeign && !workPermitExempt && workPermitExpiresOn ? { workPermitExpiresOn } : {}),
        employment: buildEmploymentPayload(terms, addFormCurrency, addFormLocale),
      }),
    onSuccess: async (written, mode, scope) => {
      const createdName = name.trim();
      await refresh();
      if (!isSameAddOrg(scope)) return;
      if (!mountedRef.current) {
        toast(t('createdToast', { name: createdName }));
        return;
      }
      if (mode === 'save_and_link' && written?.employeeId) {
        setCreatedEmployee({ id: written.employeeId, name: createdName });
        createLink.mutate(written.employeeId);
        return;
      }
      toast(t('createdToast', { name: createdName }));
      if (onSaved) onSaved();
      else onClose();
    },
    onError: (err, _vars, scope) => {
      if (!isSameAddOrg(scope)) return;
      toast(errorMessage(err), 'error');
      if (!mountedRef.current) return;
      if (effectiveLinkedUserId) {
        const errObj = err as { code?: unknown; data?: { code?: unknown } } | null;
        const code = typeof errObj?.code === 'string' ? errObj.code : typeof errObj?.data?.code === 'string' ? errObj.data.code : null;
        if (code === 'HR_MEMBER_ALREADY_LINKED' || code === 'HR_MEMBER_NOT_FOUND' || code === 'HR_MEMBER_ROLE_VIEWER') {
          setLinkedUserId('');
          setAutoFilledMemberName('');
        }
        if (code === 'HR_MEMBER_NOT_FOUND' || code === 'HR_MEMBER_ROLE_VIEWER') {
          void queryClient.invalidateQueries({ queryKey: orpc.org.get.key() });
        }
        void queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.employees.linkSummary.key() });
      }
    },
  });
  const id = 'hr-add';
  const focusInvalidInForm = (form: HTMLFormElement, tier2FieldsOk: boolean) => {
    const needsTier2Open =
      !tier2FieldsOk || Boolean(moreDetailsRef.current && hasInvalidDate(moreDetailsRef.current));
    if (needsTier2Open) {
      setMoreOpen(true);
    }
    const focusedNow = focusFirstInvalid(form);
    if ((!focusedNow || (needsTier2Open && !moreOpen)) && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        focusFirstInvalid(form);
      });
    }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (createdEmployee !== null) return;
    if (name.trim() === '' || !termsValid(terms, addFormCurrency, addFormLocale) || contractErrors.length > 0 || save.isPending || createLink.isPending) return;
    const tier2FieldsOk = fields.checkAll(['taxCode', 'bankCode', 'insuranceNumber', 'workPermitNumber']);
    if (!tier2FieldsOk || hasInvalidDate(event.currentTarget)) {
      focusInvalidInForm(event.currentTarget, tier2FieldsOk);
      return;
    }
    save.mutate('save');
  };
  const handleSaveAndLink = () => {
    if (save.isPending || createLink.isPending) return;
    if (createdEmployee !== null) {
      createLink.mutate(createdEmployee.id);
      return;
    }
    if (name.trim() === '' || !termsValid(terms, addFormCurrency, addFormLocale) || contractErrors.length > 0) return;
    const tier2FieldsOk = fields.checkAll(['taxCode', 'bankCode', 'insuranceNumber', 'workPermitNumber']);
    const formEl = formRef.current;
    if (!tier2FieldsOk || (formEl !== null && hasInvalidDate(formEl))) {
      if (formEl) focusInvalidInForm(formEl, tier2FieldsOk);
      return;
    }
    save.mutate('save_and_link');
  };
  const finishWithLinkCleanup = () => {
    setCreatedInvite(null);
    setCreatedEmployee(null);
    setCopiedLink(false);
    if (onSaved) onSaved();
    else onClose();
  };
  const formatExpiry = (iso: string): string => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso;
    try {
      return new Intl.DateTimeFormat(addFormLocale === 'vi' ? 'vi-VN' : 'en-US', {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date(ms));
    } catch {
      return iso;
    }
  };
  const createdFullUrl =
    createdInvite && typeof window !== 'undefined'
      ? `${window.location?.origin ?? ''}${createdInvite.path}`
      : createdInvite?.path ?? '';
  const handleCopyCreatedLink = async () => {
    if (!createdFullUrl) return;
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setCopiedLink(false);
      return;
    }
    try {
      await navigator.clipboard.writeText(createdFullUrl);
      setCopiedLink(true);
    } catch {
      setCopiedLink(false);
    }
  };
  const saveDisabled = name.trim() === '' || !termsValid(terms, addFormCurrency, addFormLocale) || contractErrors.length > 0;
  const actionBusy = save.isPending || createLink.isPending;
  const moreFilledCount = [
    address.trim(),
    identity.trim(),
    account.trim(),
    bank,
    birth,
    tax.trim(),
    isGlobalOrg ? '' : insurance.trim(),
    isForeign ? '1' : '',
  ].filter(Boolean).length;
  const entitiesLoadError =
    entities === undefined && entitiesQuery.isError ? (
      <LoadError error={entitiesQuery.error} refetch={entitiesQuery.refetch} isFetching={entitiesQuery.isFetching} />
    ) : null;
  const formFields = (
    <>
      {!isGlobalOrg && (
        <div className={inSheet ? undefined : 'mt-3'}>
          <HrIdOcrAutofill
            mode="admin"
            compact
            onApplyDraft={(draft) => {
              if (draft.displayName) setName(draft.displayName);
              if (draft.address) setAddress(draft.address);
              if (draft.idNumber) setIdentity(draft.idNumber);
              if (draft.birthDate) setBirth(draft.birthDate);
              if (draft.socialInsuranceNo) setInsurance(draft.socialInsuranceNo);
              if (draft.address || draft.idNumber || draft.birthDate || draft.socialInsuranceNo) {
                setMoreOpen(true);
              }
            }}
          />
        </div>
      )}
      <div className={inSheet ? 'grid gap-3 sm:grid-cols-2' : 'mt-3 grid gap-3 sm:grid-cols-2'}>
        {memberOptions.length > 0 && (
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={`${id}-linked-member`}>{t('linkedMember')}</Label>
            <NativeSelect
              id={`${id}-linked-member`}
              className={`w-full max-w-full ${PHONE_SELECT_TARGET}`}
              value={effectiveLinkedUserId}
              onChange={(e) => handleLinkedMemberChange(e.target.value)}
              data-testid="hr-add-linked-member"
            >
              <NativeSelectOption value="">{t('noLinkedMember')}</NativeSelectOption>
              {memberOptions.map((member) => (
                <NativeSelectOption key={member.userId} value={member.userId}>
                  {memberOptionLabel(member)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <p className="text-xs text-muted-foreground">{t('addLinkedMemberHint')}</p>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor={`${id}-name`}>{t('name')}</Label>
          <Input
            {...(nameInputRef ? { ref: nameInputRef } : {})}
            id={`${id}-name`}
            autoFocus={inSheet}
            value={name}
            maxLength={200}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        {entityList.length > 1 && (
          <div className="space-y-1">
            <Label htmlFor={`${id}-legal-entity`}>{t('legalEntity')}</Label>
            <NativeSelect
              id={`${id}-legal-entity`}
              className="w-full max-w-full"
              value={targetEntityId}
              onChange={(e) => {
                setLegalEntityId(e.target.value);
                setDepartmentId('');
                setTerms((prev) => applyDepartmentDefaultPayFunction(prev, '', [], payFunctionManual));
              }}
              data-testid="hr-add-legal-entity"
            >
              {entityList.map((entity) => (
                <NativeSelectOption key={entity.id} value={entity.id}>
                  {entity.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor={`${id}-department`}>{t('departments.field')}</Label>
          <NativeSelect
            id={`${id}-department`}
            className="w-full max-w-full"
            value={departmentId}
            onChange={(e) => {
              const nextId = e.target.value;
              setDepartmentId(nextId);
              setTerms((prev) => applyDepartmentDefaultPayFunction(prev, nextId, entityDepartments, payFunctionManual));
            }}
            data-testid="hr-add-department"
          >
            <NativeSelectOption value="">{t('departments.unassigned')}</NativeSelectOption>
            {entityDepartments.map((d) => (
              <NativeSelectOption key={d.id} value={d.id}>
                {d.code ? `${d.name} (${d.code})` : d.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-job-title`}>{t('jobTitle')}</Label>
          <Input
            id={`${id}-job-title`}
            value={jobTitle}
            maxLength={HR_JOB_TITLE_MAX}
            onChange={(e) => setJobTitle(e.target.value)}
            data-testid="hr-add-job-title"
          />
        </div>
        <TermsFields
          id={id}
          progressive
          isGlobalOrg={isGlobalOrg}
          value={terms}
          onChange={(patch) => {
            if (patch.payFunction !== undefined) setPayFunctionManual(true);
            setTerms((s) => ({ ...s, ...patch }));
          }}
        />
      </div>
      <div ref={moreDetailsRef} className={!inSheet ? 'mt-3' : undefined}>
        <DisclosureCard
          title={isGlobalOrg ? t('addMoreDetailsGlobalTitle') : t('addMoreDetailsTitle')}
          summary={isGlobalOrg ? t('addMoreDetailsGlobalHint') : t('addMoreDetailsHint')}
          badge={
            moreFilledCount > 0 ? (
              <Badge variant="secondary" data-testid="hr-add-more-count">
                {moreFilledCount}
              </Badge>
            ) : undefined
          }
          open={moreOpen}
          onOpenChange={setMoreOpen}
          keepMounted
          data-testid="hr-add-more-details"
        >
          <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${id}-address`}>{t('address')}</Label>
            <Input id={`${id}-address`} value={address} maxLength={500} onChange={(e) => setAddress(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-identity`}>{isGlobalOrg ? t('globalIdentityNumber') : t('identityNumber')}</Label>
            <Input id={`${id}-identity`} value={identity} maxLength={30} autoComplete="off" onChange={(e) => setIdentity(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-account`}>{t('accountNumber')}</Label>
            <Input id={`${id}-account`} value={account} maxLength={34} autoComplete="off" onChange={(e) => setAccount(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-bank`}>{isGlobalOrg ? t('globalBankCode') : t('bankName')}</Label>
            {isGlobalOrg ? (
              <>
                <Input
                  {...fieldControl(`${id}-bank`, { error: Boolean(fields.of('bankCode')) })}
                  value={bank}
                  maxLength={12}
                  autoComplete="off"
                  onChange={(e) => {
                    setBank(e.target.value);
                    fields.edit('bankCode');
                  }}
                  onBlur={(e) => fields.blur('bankCode', e.target.value)}
                  data-testid="hr-add-global-bank-code"
                />
                <FieldError id={`${id}-bank`}>{fields.of('bankCode')}</FieldError>
              </>
            ) : (
              <BankSelect id={`${id}-bank`} variant="combobox" value={bank} onChange={setBank} />
            )}
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-birth`}>{t('birthDate')}</Label>
            <DateInput id={`${id}-birth`} min="1900-01-01" max={vietnamToday()} value={birth} onChange={(v) => setBirth(v)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-tax`}>{isGlobalOrg ? t('globalTaxCode') : t('taxCode')}</Label>
            <Input
              {...fieldControl(`${id}-tax`, { error: Boolean(fields.of('taxCode')) })}
              value={tax}
              inputMode={isGlobalOrg ? undefined : 'numeric'}
              maxLength={isGlobalOrg ? 30 : 20}
              autoComplete="off"
              onChange={(e) => {
                setTax(e.target.value);
                fields.edit('taxCode');
              }}
              onBlur={(e) => fields.blur('taxCode', e.target.value)}
            />
            <FieldError id={`${id}-tax`}>{fields.of('taxCode')}</FieldError>
          </div>
          {!isGlobalOrg && (
            <div className="space-y-1">
              <Label htmlFor={`${id}-insurance`}>{t('insuranceNumber')}</Label>
              <Input
                {...fieldControl(`${id}-insurance`, { error: Boolean(fields.of('insuranceNumber')) })}
                value={insurance}
                inputMode="numeric"
                maxLength={20}
                autoComplete="off"
                onChange={(e) => {
                  setInsurance(e.target.value);
                  fields.edit('insuranceNumber');
                }}
                onBlur={(e) => fields.blur('insuranceNumber', e.target.value)}
              />
              <FieldError id={`${id}-insurance`}>{fields.of('insuranceNumber')}</FieldError>
            </div>
          )}
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm sm:col-span-2">
            <Checkbox
              checked={isForeign}
              onCheckedChange={(checked) => {
                const next = Boolean(checked);
                setIsForeign(next);
                if (!next) fields.edit('workPermitNumber');
              }}
              data-testid="hr-add-is-foreign"
            />
            {t('isForeignWorker')}
          </label>
          {isForeign && (
            <div className="grid gap-3 rounded-md bg-muted/30 p-3 sm:col-span-2 sm:grid-cols-2" data-testid="hr-add-foreign-section">
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm sm:col-span-2">
                <Checkbox
                  checked={workPermitExempt}
                  onCheckedChange={(checked) => {
                    setWorkPermitExempt(Boolean(checked));
                    fields.edit('workPermitNumber');
                  }}
                  data-testid="hr-add-work-permit-exempt"
                />
                {t('workPermitExempt')}
              </label>
              {!workPermitExempt && (
                <>
                  <div className="space-y-1">
                    <Label htmlFor={`${id}-work-permit-number`}>{t('workPermitNumber')}</Label>
                    <Input
                      {...fieldControl(`${id}-work-permit-number`, { error: Boolean(fields.of('workPermitNumber')) })}
                      value={workPermitNumber}
                      maxLength={30}
                      autoComplete="off"
                      onChange={(e) => {
                        setWorkPermitNumber(e.target.value);
                        fields.edit('workPermitNumber');
                      }}
                      onBlur={(e) => fields.blur('workPermitNumber', e.target.value)}
                      data-testid="hr-add-work-permit-number"
                    />
                    <FieldError id={`${id}-work-permit-number`}>{fields.of('workPermitNumber')}</FieldError>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`${id}-work-permit-expires`}>{t('workPermitExpiresOn')}</Label>
                    <DateInput
                      id={`${id}-work-permit-expires`}
                      value={workPermitExpiresOn}
                      onChange={(v) => setWorkPermitExpiresOn(v)}
                      data-testid="hr-add-work-permit-expires"
                    />
                  </div>
                </>
              )}
            </div>
          )}
          </div>
        </DisclosureCard>
      </div>
      <p className={inSheet ? 'text-xs text-muted-foreground' : 'mt-2 text-xs text-muted-foreground'}>{t('sealedHint')}</p>
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
    </>
  );

  const linkResultCard = createdInvite ? (
    <Alert data-testid="hr-quick-add-link-card">
      <AlertTitle>{t('quickAdd.linkCreatedTitle')}</AlertTitle>
      <AlertDescription className="mt-1 space-y-3">
        <p className="text-xs text-muted-foreground">
          {t('quickAdd.linkCreatedHint', { name: createdEmployee?.name ?? name.trim() })}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <code
            className="min-w-0 flex-1 break-all rounded border border-border bg-muted/40 px-2.5 py-2 text-xs text-foreground"
            data-testid="hr-quick-add-link-url"
          >
            {createdFullUrl}
          </code>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => void handleCopyCreatedLink()}
            data-testid="hr-quick-add-link-copy"
          >
            {copiedLink ? t('quickAdd.copied') : t('quickAdd.copyLink')}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-quick-add-link-expiry">
          {t('quickAdd.expiresAt', { at: formatExpiry(createdInvite.expiresAt) })}
        </p>
      </AlertDescription>
    </Alert>
  ) : createdEmployee !== null && createLink.error ? (
    <Alert variant="destructive" data-testid="hr-quick-add-link-retry-card">
      <AlertTitle>{t('quickAdd.linkFailedTitle')}</AlertTitle>
      <AlertDescription className="mt-1 space-y-2">
        <p className="text-xs">{t('quickAdd.linkFailedHint')}</p>
        <ErrorText>{errorMessage(createLink.error)}</ErrorText>
        <div className="flex flex-wrap gap-2 pt-1">
          <Button
            type="button"
            size="sm"
            className={PHONE_TARGET}
            loading={createLink.isPending}
            onClick={() => createLink.mutate(createdEmployee.id)}
            data-testid="hr-quick-add-link-retry"
          >
            {t('quickAdd.retryLink')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={PHONE_TARGET}
            onClick={finishWithLinkCleanup}
            data-testid="hr-quick-add-link-retry-close"
          >
            {t('quickAdd.done')}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  ) : createdEmployee !== null && createLink.isPending ? (
    <Alert data-testid="hr-quick-add-link-pending">
      <AlertTitle>{t('quickAdd.generatingLink')}</AlertTitle>
      <AlertDescription className="text-xs text-muted-foreground">{createdEmployee.name}</AlertDescription>
    </Alert>
  ) : null;

  if (inSheet) {
    return (
      <>
        <SheetHeader>
          <SheetTitle>{t('newTitle')}</SheetTitle>
        </SheetHeader>
        {createdInvite ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <SheetBody className="space-y-4">{linkResultCard}</SheetBody>
            <SheetFooter>
              <Button
                type="button"
                className={PHONE_TARGET}
                onClick={finishWithLinkCleanup}
                data-testid="hr-quick-add-link-done"
              >
                {t('quickAdd.done')}
              </Button>
            </SheetFooter>
          </div>
        ) : (
          <form ref={formRef} id="hr-add-employee-form" noValidate onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
            <SheetBody className="space-y-4">
              {entitiesLoadError}
              {linkResultCard}
              {createdEmployee === null && formFields}
            </SheetBody>
            <SheetFooter>
              <Button type="button" variant="ghost" className={PHONE_TARGET} onClick={createdEmployee !== null ? finishWithLinkCleanup : onClose} data-testid="hr-employee-cancel">
                {t('cancel')}
              </Button>
              {createdEmployee === null && (
                <Button
                  type="submit"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={save.isPending && save.variables === 'save'}
                  disabled={saveDisabled || actionBusy}
                  data-testid="hr-employee-save"
                >
                  {t('save')}
                </Button>
              )}
              <Button
                type="button"
                className={PHONE_TARGET}
                loading={(save.isPending && save.variables === 'save_and_link') || createLink.isPending}
                disabled={(createdEmployee === null && saveDisabled) || actionBusy}
                onClick={handleSaveAndLink}
                data-testid="hr-employee-save-and-link"
              >
                {createLink.isPending
                  ? t('quickAdd.generatingLink')
                  : createdEmployee !== null
                    ? t('quickAdd.retryLink')
                    : t('quickAdd.saveAndGenerateLink')}
              </Button>
            </SheetFooter>
          </form>
        )}
      </>
    );
  }

  return (
    <Card className="mb-6 block p-4" aria-label={t('newTitle')} data-testid="hr-employee-form">
      <h2 className="text-base font-medium text-foreground">{t('newTitle')}</h2>
      {entitiesLoadError}
      {createdInvite ? (
        <div className="mt-3 space-y-3">
          {linkResultCard}
          <Button
            type="button"
            className={PHONE_TARGET}
            onClick={finishWithLinkCleanup}
            data-testid="hr-quick-add-link-done"
          >
            {t('quickAdd.done')}
          </Button>
        </div>
      ) : (
        <form ref={formRef} noValidate onSubmit={submit}>
          {linkResultCard && <div className="mt-3">{linkResultCard}</div>}
          {createdEmployee === null && formFields}
          <div className="mt-4 flex flex-wrap gap-2">
            <Button
              type="button"
              className={PHONE_TARGET}
              loading={(save.isPending && save.variables === 'save_and_link') || createLink.isPending}
              disabled={(createdEmployee === null && saveDisabled) || actionBusy}
              onClick={handleSaveAndLink}
              data-testid="hr-employee-save-and-link"
            >
              {createLink.isPending
                ? t('quickAdd.generatingLink')
                : createdEmployee !== null
                  ? t('quickAdd.retryLink')
                  : t('quickAdd.saveAndGenerateLink')}
            </Button>
            {createdEmployee === null && (
              <Button
                type="submit"
                variant="outline"
                className={PHONE_TARGET}
                loading={save.isPending && save.variables === 'save'}
                disabled={saveDisabled || actionBusy}
                data-testid="hr-employee-save"
              >
                {t('save')}
              </Button>
            )}
            <Button type="button" variant="ghost" className={PHONE_TARGET} onClick={createdEmployee !== null ? finishWithLinkCleanup : onClose} data-testid="hr-employee-cancel">
              {t('cancel')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}



export function LeaveApprovalQueue() {
  const t = useTranslations('hrEmployees');
  const tm = useTranslations('hrMy');
  const f = useFormat();
  const mountedRef = useMountedRef();
  const [statusFilter, setStatusFilter] = useState<HrLeaveRequestStatus | ''>('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const listRef = useRef<HTMLDivElement>(null);

  const leaveListOptions = orpc.hr.leaveRequests.list.queryOptions({
    input: {
      limit: 100,
      ...(statusFilter ? { status: statusFilter } : {}),
    },
  });

  const q = useQuery({
    ...leaveListOptions,
    ...ONCE,
  });

  const restoreLeaveNote = (requestId: string, note: string) => {
    setNotes((cur) => ({ ...cur, [requestId]: note }));
  };

  const clearLeaveNote = (requestId: string) => {
    setNotes((cur) => {
      if (!(requestId in cur)) return cur;
      const next = { ...cur };
      delete next[requestId];
      return next;
    });
  };

  const approveL1 = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.leaveRequests.approveL1({ requestId, ...(note ? { note } : {}) }),
    onMutate: (vars) =>
      prepareOptimisticQueueMutation<HrLeaveRequestView>({
        itemId: vars.requestId,
        cancelPrefixKey: orpc.hr.leaveRequests.list.key(),
        queryKey: leaveListOptions.queryKey,
        statusFilter,
        nextStatus: 'pending_final',
        previousNote: notes[vars.requestId],
        clearNote: () => clearLeaveNote(vars.requestId),
        updateRow: (row) => ({
          ...row,
          status: 'pending_final',
          l1ActedAt: vietnamToday(),
          ...(vars.note ? { decisionNote: vars.note } : {}),
        }),
      }),
    onError: (err, _vars, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        restoreNote: restoreLeaveNote,
        formatRollbackToast: (message) => t('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      toast(t('toast.leaveL1Approved'));
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refresh();
    },
  });
  const approveFinal = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.leaveRequests.approveFinal({ requestId, ...(note ? { note } : {}) }),
    onMutate: (vars) =>
      prepareOptimisticQueueMutation<HrLeaveRequestView>({
        itemId: vars.requestId,
        cancelPrefixKey: orpc.hr.leaveRequests.list.key(),
        queryKey: leaveListOptions.queryKey,
        statusFilter,
        nextStatus: 'approved',
        previousNote: notes[vars.requestId],
        clearNote: () => clearLeaveNote(vars.requestId),
        updateRow: (row) => ({
          ...row,
          status: 'approved',
          finalActedAt: vietnamToday(),
          ...(vars.note ? { decisionNote: vars.note } : {}),
        }),
      }),
    onError: (err, _vars, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        restoreNote: restoreLeaveNote,
        formatRollbackToast: (message) => t('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      toast(t('toast.leaveApproved'));
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refresh();
    },
  });
  const reject = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.leaveRequests.reject({ requestId, ...(note ? { note } : {}) }),
    onMutate: (vars) =>
      prepareOptimisticQueueMutation<HrLeaveRequestView>({
        itemId: vars.requestId,
        cancelPrefixKey: orpc.hr.leaveRequests.list.key(),
        queryKey: leaveListOptions.queryKey,
        statusFilter,
        nextStatus: 'rejected',
        previousNote: notes[vars.requestId],
        clearNote: () => clearLeaveNote(vars.requestId),
        updateRow: (row) => ({
          ...row,
          status: 'rejected',
          finalActedAt: vietnamToday(),
          ...(vars.note ? { decisionNote: vars.note } : {}),
        }),
      }),
    onError: (err, _vars, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        restoreNote: restoreLeaveNote,
        formatRollbackToast: (message) => t('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      toast(t('toast.leaveRejected'));
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refresh();
    },
  });

  const rows: readonly HrLeaveRequestView[] = q.data ?? [];
  const peek = useListPeekNav({
    items: rows,
    getId: (row) => row.id,
    containerRef: listRef,
    resetKey: statusFilter,
  });
  const activeRow = peek.activeItem;

  useEffect(() => {
    if (!approveL1.isPending) approveL1.reset?.();
    if (!approveFinal.isPending) approveFinal.reset?.();
    if (!reject.isPending) reject.reset?.();
  }, [activeRow?.id]);

  return (
    <Card className="mt-6 block space-y-3 p-4" data-testid="hr-leave-queue">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('leaveQueue.title')}</h2>
          <p className="text-xs text-muted-foreground">{t('leaveQueue.subtitle')}</p>
        </div>
        <NativeSelect
          aria-label={t('leaveQueue.filterLabel')}
          className={PHONE_SELECT_TARGET}
          value={statusFilter}
          onChange={(ev) => {
            const next = (ev.target.value || '') as HrLeaveRequestStatus | '';
            startTransition(() => setStatusFilter(next));
          }}
          data-testid="hr-leave-queue-filter"
        >
          <NativeSelectOption value="">{t('leaveQueue.filterAll')}</NativeSelectOption>
          {HR_LEAVE_REQUEST_STATUSES.map((s) => (
            <NativeSelectOption key={s} value={s}>
              {tm(`leave.statuses.${s}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {approveL1.error && <ErrorText>{errorMessage(approveL1.error)}</ErrorText>}
      {approveFinal.error && <ErrorText>{errorMessage(approveFinal.error)}</ErrorText>}
      {reject.error && <ErrorText>{errorMessage(reject.error)}</ErrorText>}
      {q.isPending ? (
        <QueueCardsSkeleton rows={2} testId="hr-leave-queue-skeleton" />
      ) : q.error ? (
        <ErrorText>{errorMessage(q.error)}</ErrorText>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="hr-leave-queue-empty">
          {t('leaveQueue.empty')}
        </p>
      ) : (
        <div ref={listRef} className="divide-y divide-border overflow-hidden rounded-md bg-muted/30">
          {rows.map((r) => {
            const note = notes[r.id]?.trim() || undefined;
            const pending = r.status === 'pending_l1' || r.status === 'pending_final';
            const selected = peek.selectedId === r.id;
            return (
              <div
                key={r.id}
                data-peek-row={r.id}
                data-selected={selected ? 'true' : undefined}
                onClick={(event) => peek.onRowClick(r.id, event)}
                className={cn(
                  'cursor-pointer space-y-2 p-3 text-sm transition-colors',
                  selected ? 'bg-primary/10 ring-1 ring-inset ring-primary/40' : 'hover:bg-muted/50',
                )}
                data-testid="hr-leave-queue-row"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{r.employeeName}</span>
                    {r.departmentName && <Badge variant="outline">{r.departmentName}</Badge>}
                    <span>{tm('leave.dates', { start: f.date(r.startOn), end: f.date(r.endOn), days: r.days })}</span>
                    <Badge variant="outline">{tm(`leave.kinds.${r.kind}`)}</Badge>
                    <Badge variant="secondary">{tm(`leave.statuses.${r.status}`)}</Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {(() => {
                      const orgSlug = getCurrentOrg();
                      return orgSlug ? (
                        <Link
                          to={messengerObjectThreadPath(orgSlug, 'hr_leave_request', r.id) as never}
                          onClick={(event) => event.stopPropagation()}
                          className={buttonVariants({ variant: 'ghost', size: 'xs', className: PHONE_TARGET })}
                          data-testid="hr-leave-messenger-link"
                        >
                          {t('leaveQueue.discussInMessenger')}
                        </Link>
                      ) : null;
                    })()}
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className={PHONE_TARGET}
                      data-peek-trigger={r.id}
                      data-testid="hr-leave-queue-peek-btn"
                      aria-label={t('peek.inspectOf', { name: r.employeeName })}
                      onClick={() => peek.openPeek(r.id)}
                    >
                      {t('peek.inspect')}
                    </Button>
                  </div>
                </div>
                {(r.hospitalDischargeOn || r.bhxhCertificateNo) && (
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {[
                      r.hospitalDischargeOn ? tm('leave.hospitalDischargeMeta', { date: f.date(r.hospitalDischargeOn) }) : null,
                      r.bhxhCertificateNo ? tm('leave.bhxhCertificateMeta', { code: r.bhxhCertificateNo }) : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                )}
                {r.reason && <p className="text-xs text-muted-foreground">{r.reason}</p>}
                <HrTeammateOverlapAlert overlaps={r.teammateOverlaps} />
                {(r.l1ApproverName || r.finalActedByName || r.decisionNote) && (
                  <p className="text-xs text-muted-foreground">
                    {[
                      r.l1ApproverName ? t('leaveQueue.l1Trail', { name: r.l1ApproverName }) : null,
                      r.finalActedByName ? t('leaveQueue.finalTrail', { name: r.finalActedByName }) : null,
                      r.decisionNote ?? null,
                    ]
                      .filter(Boolean)
                      .join(' - ')}
                  </p>
                )}
                {pending && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      className="min-w-48 flex-1 max-md:min-h-11"
                      aria-label={t('leaveQueue.notePlaceholder')}
                      placeholder={t('leaveQueue.notePlaceholder')}
                      value={notes[r.id] ?? ''}
                      onChange={(ev) => setNotes((cur) => ({ ...cur, [r.id]: ev.target.value }))}
                      data-testid="hr-leave-queue-note"
                    />
                    {r.status === 'pending_l1' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={approveL1.isPending && approveL1.variables?.requestId === r.id}
                        disabled={approveL1.isPending || approveFinal.isPending || reject.isPending}
                        onClick={() => approveL1.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                        data-testid="hr-leave-queue-approve-l1"
                      >
                        {t('leaveQueue.approveL1')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={approveFinal.isPending && approveFinal.variables?.requestId === r.id}
                      disabled={approveL1.isPending || approveFinal.isPending || reject.isPending}
                      onClick={() => approveFinal.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-leave-queue-approve-final"
                    >
                      {t('leaveQueue.approveFinal')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={reject.isPending && reject.variables?.requestId === r.id}
                      disabled={approveL1.isPending || approveFinal.isPending || reject.isPending}
                      onClick={() => reject.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-leave-queue-reject"
                    >
                      {t('leaveQueue.reject')}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {activeRow ? (() => {
        const pending = activeRow.status === 'pending_l1' || activeRow.status === 'pending_final';
        const note = notes[activeRow.id]?.trim() || undefined;
        const trail = [
          activeRow.l1ApproverName ? t('leaveQueue.l1Trail', { name: activeRow.l1ApproverName }) : null,
          activeRow.finalActedByName ? t('leaveQueue.finalTrail', { name: activeRow.finalActedByName }) : null,
        ]
          .filter(Boolean)
          .join(' - ');
        return (
          <HrApprovalPeekSheet
            peek={peek}
            testId="hr-leave-peek-sheet"
            title={activeRow.employeeName}
            description={tm('leave.dates', { start: f.date(activeRow.startOn), end: f.date(activeRow.endOn), days: activeRow.days })}
            badges={
              <>
                <Badge variant="outline">{tm(`leave.kinds.${activeRow.kind}`)}</Badge>
                <Badge variant="secondary">{tm(`leave.statuses.${activeRow.status}`)}</Badge>
              </>
            }
            fields={[
              { label: t('peek.employee'), value: activeRow.employeeName },
              ...(activeRow.departmentName ? [{ label: t('peek.department'), value: activeRow.departmentName }] : []),
              { label: t('peek.status'), value: tm(`leave.statuses.${activeRow.status}`) },
              {
                label: tm('leave.kind'),
                value: `${tm(`leave.kinds.${activeRow.kind}`)} · ${tm('leave.dates', {
                  start: f.date(activeRow.startOn),
                  end: f.date(activeRow.endOn),
                  days: activeRow.days,
                })}`,
              },
              ...(activeRow.hospitalDischargeOn
                ? [{ label: tm('leave.hospitalDischargeOn'), value: f.date(activeRow.hospitalDischargeOn) }]
                : []),
              ...(activeRow.bhxhCertificateNo
                ? [{ label: tm('leave.bhxhCertificateNo'), value: activeRow.bhxhCertificateNo }]
                : []),
              ...(activeRow.reason ? [{ label: t('peek.reason'), value: activeRow.reason, span2: true }] : []),
              ...(activeRow.teammateOverlaps?.length
                ? [
                    {
                      label: t('overlapWarning', { count: String(activeRow.teammateOverlaps.length) }),
                      value: activeRow.teammateOverlaps.map((o) => `${o.employeeName} (${o.startOn} - ${o.endOn})`).join(', '),
                      span2: true,
                    },
                  ]
                : []),
              ...(trail ? [{ label: t('peek.details'), value: trail, span2: true }] : []),
              ...(activeRow.decisionNote ? [{ label: t('peek.decisionNote'), value: activeRow.decisionNote, span2: true }] : []),
            ]}
            noteSection={
              pending
                ? {
                    id: `hr-leave-peek-note-${activeRow.id}`,
                    value: notes[activeRow.id] ?? '',
                    placeholder: t('leaveQueue.notePlaceholder'),
                    onChange: (next) => setNotes((cur) => ({ ...cur, [activeRow.id]: next })),
                    testId: 'hr-leave-peek-note',
                  }
                : null
            }
            errorMessage={
              approveL1.error || approveFinal.error || reject.error
                ? errorMessage(approveL1.error ?? approveFinal.error ?? reject.error)
                : null
            }
            actions={
              pending
                ? [
                    ...(activeRow.status === 'pending_l1'
                      ? [
                          {
                            label: t('leaveQueue.approveL1'),
                            variant: 'outline' as const,
                            disabled: approveL1.isPending || approveFinal.isPending || reject.isPending,
                            loading: approveL1.isPending && approveL1.variables?.requestId === activeRow.id,
                            onClick: () => approveL1.mutate({ requestId: activeRow.id, ...(note ? { note } : {}) }),
                            testId: 'hr-leave-peek-approve-l1',
                          },
                        ]
                      : []),
                    {
                      label: t('leaveQueue.reject'),
                      variant: 'outline',
                      disabled: approveL1.isPending || approveFinal.isPending || reject.isPending,
                      loading: reject.isPending && reject.variables?.requestId === activeRow.id,
                      onClick: () => reject.mutate({ requestId: activeRow.id, ...(note ? { note } : {}) }),
                      testId: 'hr-leave-peek-reject',
                    },
                    {
                      label: t('leaveQueue.approveFinal'),
                      variant: 'default',
                      disabled: approveL1.isPending || approveFinal.isPending || reject.isPending,
                      loading: approveFinal.isPending && approveFinal.variables?.requestId === activeRow.id,
                      onClick: () => approveFinal.mutate({ requestId: activeRow.id, ...(note ? { note } : {}) }),
                      testId: 'hr-leave-peek-approve-final',
                    },
                  ]
                : []
            }
          />
        );
      })() : null}
    </Card>
  );
}

type HrEmployeesFocus = '' | 'probation' | 'expiring';

function readInitialFocus(): HrEmployeesFocus {
  if (typeof window === 'undefined' || typeof window.location?.search !== 'string') return '';
  const focus = new URLSearchParams(window.location.search).get('focus');
  return focus === 'probation' || focus === 'expiring' ? focus : '';
}

export function readInitialMissingFilter(search?: string): '' | HrEmployeeMissingFilter {
  const raw =
    search !== undefined
      ? search
      : typeof window !== 'undefined' && typeof window.location?.search === 'string'
        ? window.location.search
        : '';
  const missing = new URLSearchParams(raw).get('missing');
  return missing && (HR_EMPLOYEE_MISSING_FILTERS as readonly string[]).includes(missing)
    ? (missing as HrEmployeeMissingFilter)
    : '';
}

export function readInitialOnboardingFilter(search?: string): '' | HrEmployeeOnboardingFilter {
  const raw =
    search !== undefined
      ? search
      : typeof window !== 'undefined' && typeof window.location?.search === 'string'
        ? window.location.search
        : '';
  const onboarding = new URLSearchParams(raw).get('onboarding');
  return onboarding && (HR_EMPLOYEE_ONBOARDING_FILTERS as readonly string[]).includes(onboarding)
    ? (onboarding as HrEmployeeOnboardingFilter)
    : '';
}

export function readsJobPayChangesSection(search: string): boolean {
  const params = new URLSearchParams(search);
  return params.get('tab') === 'approvals' && params.get('section') === 'job_pay_changes';
}

export function readsScheduledChangesFilter(search: string): boolean {
  return new URLSearchParams(search).get('filter') === 'scheduled_changes';
}

interface EmployeesSearchTarget {
  actionNew: boolean;
  employeeId: string | null;
  openProbation: boolean;
  openOffboarding: boolean;
  openContracts: boolean;
}

function readEmployeesSearchTarget(): EmployeesSearchTarget {
  if (typeof window === 'undefined' || typeof window.location?.search !== 'string') {
    return { actionNew: false, employeeId: null, openProbation: false, openOffboarding: false, openContracts: false };
  }
  const params = new URLSearchParams(window.location.search);
  const employeeId = params.get('employeeId');
  const tab = params.get('tab');
  return {
    actionNew: params.get('action') === 'new',
    employeeId: employeeId && /^[0-9a-f-]{36}$/i.test(employeeId) ? employeeId : null,
    openProbation: tab === 'probation',
    openOffboarding: tab === 'offboarding',
    openContracts: tab === 'contracts',
  };
}

function readHrRouteOrgSlug(router?: { state?: { location?: { pathname?: string } } }): string {
  const pathname =
    typeof router?.state?.location?.pathname === 'string'
      ? router.state.location.pathname
      : typeof window !== 'undefined' && typeof window.location?.pathname === 'string'
        ? window.location.pathname
        : '';
  const match = /^\/([^/]+)\/hr(?:\/|$)/.exec(pathname);
  return match?.[1] ?? '';
}

function hasRenewalAlert(row: Pick<HrEmployeeSummary, 'status' | 'current' | 'contractAlerts'>): boolean {
  if (row.status !== 'active' || row.current === null) return false;
  return row.contractAlerts.some(
    (a) =>
      a.code === 'probation_ending_soon' ||
      a.code === 'must_convert_to_indefinite' ||
      (row.current?.contractType === 'fixed_term' &&
        (a.code === 'contract_expiring_soon' || a.code === 'contract_expired')),
  );
}

function matchesFocusFilter(row: HrEmployeeSummary, focus: HrEmployeesFocus): boolean {
  if (focus === '') return true;
  if (row.status !== 'active' || row.current === null) return false;
  if (focus === 'probation') {
    const today = vietnamToday();
    const hasUpcoming = row.contractAlerts.some(
      (a) =>
        a.code === 'probation_ending_soon' &&
        a.daysRemaining !== null &&
        a.daysRemaining >= 0 &&
        a.daysRemaining <= 30,
    );
    const hasOverdue = row.current.probationEndOn !== null && row.current.probationEndOn < today;
    return hasUpcoming || hasOverdue;
  }
  if (row.current.contractType !== 'fixed_term') return false;
  return row.contractAlerts.some(
    (a) =>
      (a.code === 'contract_expiring_soon' &&
        a.daysRemaining !== null &&
        a.daysRemaining >= 0 &&
        a.daysRemaining <= 30) ||
      a.code === 'contract_expired',
  );
}

// Isolate offscreen layout/paint while clamping skipped intrinsic height so adjacent panels never overlap (#9371).
function BelowFoldSection({
  minHeightPx,
  children,
}: {
  minHeightPx: number;
  children: ReactNode;
}) {
  return (
    <div
      className="ludy-cv-auto overflow-hidden [&>[data-slot=card]]:my-0 [&>[data-slot=card]]:h-full"
      style={{ containIntrinsicSize: `auto ${minHeightPx}px` }}
    >
      {children}
    </div>
  );
}

export type HrEmployeesTab = 'directory' | 'records' | 'approvals' | 'settings';

export function resolveEmployeesTabParam(
  search: string,
  fallback: HrEmployeesTab = 'directory',
): HrEmployeesTab {
  const params = new URLSearchParams(search);
  const tab = params.get('tab');
  if (tab === 'directory' || tab === 'records' || tab === 'approvals' || tab === 'settings') {
    return tab;
  }
  if (tab === 'staff_expenses' || tab === 'commissions') {
    return 'approvals';
  }
  return fallback;
}

export function readsStaffExpensesSection(search: string): boolean {
  const params = new URLSearchParams(search);
  return params.get('tab') === 'staff_expenses' || params.get('section') === 'staff_expenses';
}

export function readsCommissionsSection(search: string): boolean {
  const params = new URLSearchParams(search);
  return params.get('tab') === 'commissions' || params.get('section') === 'commissions';
}

export function readsCertificatesSection(search: string): boolean {
  const params = new URLSearchParams(search);
  return params.get('tab') === 'records' && params.get('section') === 'certificates';
}

export function readsAppraisalsSection(search: string): boolean {
  const params = new URLSearchParams(search);
  return params.get('tab') === 'records' && params.get('section') === 'appraisals';
}

/** Derives the signed-in user's linked employeeId from the unfiltered active employee roster. */
export function deriveCurrentEmployeeId(
  employees: readonly Pick<HrEmployeeSummary, 'id' | 'linkedUserId'>[],
  currentUserId: string | null,
): string | null {
  if (currentUserId === null) return null;
  return employees.find((r) => r.linkedUserId === currentUserId)?.id ?? null;
}

export function HrEmployeesPage({ initialTab = 'directory' }: { initialTab?: HrEmployeesTab } = {}) {
  const t = useTranslations('hrEmployees');
  const tc = useTranslations('common');
  const f = useFormat();
  const pageCurrency = useHrCurrency();
  const signEnabled = useSignAppEnabled();
  const [activeTab, setActiveTab] = useState<HrEmployeesTab>(() =>
    typeof window !== 'undefined' && typeof window.location?.search === 'string'
      ? resolveEmployeesTabParam(window.location.search, initialTab)
      : initialTab,
  );
  const [scrollToStaffExpenses, setScrollToStaffExpenses] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.location?.search === 'string'
      ? readsStaffExpensesSection(window.location.search)
      : false,
  );
  const [scrollToCommissions, setScrollToCommissions] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.location?.search === 'string'
      ? readsCommissionsSection(window.location.search)
      : false,
  );
  const [scrollToJobPayChanges, setScrollToJobPayChanges] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.location?.search === 'string'
      ? readsJobPayChangesSection(window.location.search)
      : false,
  );
  const [scrollToCertificates, setScrollToCertificates] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.location?.search === 'string'
      ? readsCertificatesSection(window.location.search)
      : false,
  );
  const [scrollToAppraisals, setScrollToAppraisals] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.location?.search === 'string'
      ? readsAppraisalsSection(window.location.search)
      : false,
  );
  // Changes already approved and waiting for their date, shown above the directory (the watch's deep link opens it).
  const [scheduledChangesOpen, setScheduledChangesOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.location?.search === 'string'
      ? readsScheduledChangesFilter(window.location.search)
      : false,
  );
  const org = useQuery(orpc.org.get.queryOptions());
  const isGlobalOrg = org.data?.localizationPack === 'global';
  const owner = org.data?.role === 'owner';
  const manager = owner || org.data?.role === 'admin';
  const meQ = useQuery({ ...orpc.me.get.queryOptions(), ...ONCE, enabled: manager });
  const currentUserId = meQ.data?.userId ?? null;
  const members: readonly OrgMemberOption[] = org.data?.members ?? [];
  const [showEnded, setShowEnded] = useState(false);
  const [showArchivedDepartments, setShowArchivedDepartments] = useState(false);
  const [departmentFilter, setDepartmentFilter] = useState('');
  const [focusFilter, setFocusFilter] = useState<HrEmployeesFocus>(readInitialFocus);
  const [missingFilter, setMissingFilter] = useState<'' | HrEmployeeMissingFilter>(() => readInitialMissingFilter());
  const [onboardingFilter, setOnboardingFilter] = useState<'' | HrEmployeeOnboardingFilter>(() =>
    readInitialOnboardingFilter(),
  );
  const [renewalTarget, setRenewalTarget] = useState<{ employeeId: string; mode?: HrContractRenewalMode } | null>(null);
  const deptList = useQuery({
    ...orpc.hr.departments.list.queryOptions({ input: { includeArchived: showArchivedDepartments } }),
    ...ONCE,
  });
  const departments: readonly HrDepartmentView[] = deptList.data ?? [];
  const activeDepartments = departments.filter((d) => d.archivedAt === null);
  const entitiesQuery = useQuery({ ...orpc.legalEntities.list.queryOptions(), ...ONCE, enabled: manager });
  const entities: readonly LegalEntity[] = entitiesQuery.data ?? [];
  const visibleDepartmentFilter = resolveVisibleDepartmentFilter(departmentFilter, departments, deptList.data !== undefined);
  const list = useQuery({
    ...orpc.hr.payroll.employees.list.queryOptions({
      input: {
        status: focusFilter || missingFilter || onboardingFilter ? 'active' : showEnded ? 'all' : 'active',
        ...(visibleDepartmentFilter ? { departmentId: visibleDepartmentFilter } : {}),
        ...(focusFilter ? { focus: focusFilter } : {}),
        ...(missingFilter ? { missing: missingFilter } : {}),
        ...(onboardingFilter ? { onboarding: onboardingFilter } : {}),
        limit: 200,
      },
    }),
    ...ONCE,
  });
  // Unfiltered, all-status employee totalCount (scoped to caller's legal entities) + visible linkedUserIds
  // (no directory filter or 200-row cap) so banner, AddForm picker, and 0-employee onboarding stay consistent.
  const linkSummaryQuery = useQuery({
    ...orpc.hr.payroll.employees.linkSummary.queryOptions(),
    ...ONCE,
    enabled: manager,
  });
  // Unfiltered active employee roster for Approvals & Records tab workbenches so Directory tab filters
  // never hide employees from commission plans, documents, certificates, or recognition workspaces.
  const commissionEmployeesQuery = useQuery({
    ...orpc.hr.payroll.employees.list.queryOptions({
      input: { status: 'active', limit: 200 },
    }),
    enabled: manager && (activeTab === 'approvals' || activeTab === 'records' || scheduledChangesOpen),
    ...ONCE,
  });
  const router = useRouter({ warn: false }) as
    | {
        subscribe?: (eventType: 'onResolved', fn: () => void) => () => void;
        history?: { replace?: (path: string) => void };
        state?: { location?: { pathname?: string } };
      }
    | undefined;
  const [adding, setAdding] = useState(() => readEmployeesSearchTarget().actionNew);
  const [addInitialMember, setAddInitialMember] = useState<OrgMemberOption | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const openAddSheet = useCallback((member: OrgMemberOption | null = null) => {
    setAddInitialMember(member);
    setAdding(true);
  }, []);
  const closeAddSheet = useCallback(() => {
    setAdding(false);
    setAddInitialMember(null);
  }, []);
  const addNameRef = useRef<HTMLInputElement>(null);
  const directoryListRef = useRef<HTMLDivElement>(null);
  const lastOpenerRef = useRef<HTMLElement | null>(null);
  const skipAutoPromoteIdRef = useRef<string | null>(null);
  const [detailFocusTick, setDetailFocusTick] = useState(0);
  const [pinnedEmployeeId, setPinnedEmployeeId] = useState<string | null>(() => {
    const init = readEmployeesSearchTarget();
    return init.actionNew ? null : init.employeeId;
  });
  const [peekQuickTab, setPeekQuickTab] = useState<EmployeePeekQuickTab>('all');
  const [probationOpenEmployeeId, setProbationOpenEmployeeId] = useState<string | null>(() => {
    const init = readEmployeesSearchTarget();
    return !init.actionNew && init.openProbation ? init.employeeId : null;
  });
  const [offboardingOpenEmployeeId, setOffboardingOpenEmployeeId] = useState<string | null>(() => {
    const init = readEmployeesSearchTarget();
    return !init.actionNew && init.openOffboarding ? init.employeeId : null;
  });
  const [contractsOpenEmployeeId, setContractsOpenEmployeeId] = useState<string | null>(() => {
    const init = readEmployeesSearchTarget();
    return !init.actionNew && init.openContracts ? init.employeeId : null;
  });
  const observedSlug = org.data?.slug ?? readHrRouteOrgSlug(router) ?? '';
  const [orgResetEpoch, setOrgResetEpoch] = useState<{ slug: string; epoch: number }>({
    slug: observedSlug,
    epoch: 0,
  });
  const [peekResetSeq, setPeekResetSeq] = useState(0);
  const allRows: readonly HrEmployeeSummary[] = list.data ?? [];
  const commissionEmployees: readonly HrEmployeeSummary[] =
    commissionEmployeesQuery.data ?? allRows;
  const rows = allRows.filter((row) => matchesFocusFilter(row, focusFilter));
  const rowsRef = useRef<readonly HrEmployeeSummary[]>([]);
  rowsRef.current = rows;
  const peek = useListPeekNav({
    items: rows,
    getId: (r) => r.id,
    containerRef: directoryListRef,
    enabled: activeTab === 'directory' && rows.length > 0 && pinnedEmployeeId === null,
    resetKey: `${orgResetEpoch.epoch}:${peekResetSeq}`,
  });
  const employeePeekOpen = peek.open || pinnedEmployeeId !== null;
  // Prefer an explicit pinned employeeId so navigating to an off-list ?employeeId= never shows stale peek selection.
  const activeEmployeeId = pinnedEmployeeId ?? (peek.open ? peek.selectedId : null);
  const activeEmployeeSummary =
    pinnedEmployeeId !== null
      ? (rows.find((r) => r.id === pinnedEmployeeId) ?? null)
      : peek.open
        ? peek.activeItem
        : null;
  const lastAppliedSearchRef = useRef<string>(
    typeof window !== 'undefined' && typeof window.location?.search === 'string' ? window.location.search : '',
  );

  const stripSearchParams = useCallback(
    (names: readonly string[]) => {
      if (typeof window === 'undefined' || typeof window.location?.search !== 'string') return;
      const params = new URLSearchParams(window.location.search);
      let changed = false;
      for (const name of names) {
        if (params.has(name)) {
          params.delete(name);
          changed = true;
        }
      }
      if (!changed || typeof window.location.pathname !== 'string') return;
      const nextQuery = params.toString();
      const nextSearch = nextQuery ? `?${nextQuery}` : '';
      const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash ?? ''}`;
      lastAppliedSearchRef.current = nextSearch;
      if (typeof router?.history?.replace === 'function') {
        router.history.replace(nextUrl);
      } else if (typeof window.history?.replaceState === 'function') {
        window.history.replaceState(window.history.state ?? null, '', nextUrl);
      }
    },
    [router],
  );

  const openEmployeeDetail = useCallback(
    (
      empId: string,
      options: {
        probation?: boolean;
        offboarding?: boolean;
        contracts?: boolean;
        quickTab?: EmployeePeekQuickTab;
        trigger?: HTMLElement | null;
        bumpFocus?: boolean;
      } = {},
    ) => {
      skipAutoPromoteIdRef.current = null;
      const resolvedTrigger =
        options.trigger ??
        (typeof document !== 'undefined' && typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null);
      if (resolvedTrigger) lastOpenerRef.current = resolvedTrigger;
      setPeekQuickTab(options.quickTab ?? 'all');
      setProbationOpenEmployeeId(options.probation ? empId : null);
      setOffboardingOpenEmployeeId(options.offboarding ? empId : null);
      setContractsOpenEmployeeId(options.contracts ? empId : null);
      if (options.bumpFocus) {
        setDetailFocusTick((n) => n + 1);
      }
      if (rowsRef.current.some((r) => r.id === empId)) {
        setPinnedEmployeeId(null);
        peek.openPeek(empId, resolvedTrigger);
      } else {
        setPinnedEmployeeId(empId);
        // Clear any open list peek selection so switching to an off-list employee resets J/K state cleanly.
        setPeekResetSeq((n) => n + 1);
      }
    },
    [peek.openPeek],
  );

  const handleEmployeeEnded = useCallback(
    (endedId: string) => {
      if (!showEnded || focusFilter !== '' || missingFilter !== '' || onboardingFilter !== '') {
        skipAutoPromoteIdRef.current = endedId;
        setPinnedEmployeeId(endedId);
        setPeekResetSeq((n) => n + 1);
      }
    },
    [showEnded, focusFilter, missingFilter, onboardingFilter],
  );

  const closeEmployeePeek = useCallback(() => {
    skipAutoPromoteIdRef.current = null;
    const wasPinnedFallback = !peek.open && pinnedEmployeeId !== null;
    if (peek.open) {
      peek.closePeek();
    }
    setPinnedEmployeeId(null);
    setPeekQuickTab('all');
    setProbationOpenEmployeeId(null);
    setOffboardingOpenEmployeeId(null);
    setContractsOpenEmployeeId(null);
    stripSearchParams(['employeeId', 'tab']);
    if (wasPinnedFallback && typeof window !== 'undefined' && typeof document !== 'undefined') {
      const opener = lastOpenerRef.current;
      window.setTimeout(() => {
        if (opener && opener !== document.body && opener.isConnected && opener.tabIndex >= 0) {
          opener.focus();
        }
      }, 0);
    }
  }, [peek.open, peek.closePeek, pinnedEmployeeId, stripSearchParams]);

  // Only genuine org switches increment the reset epoch; settling from empty on initial load preserves open peek state.
  useEffect(() => {
    if (!observedSlug) return;
    setOrgResetEpoch((cur) => {
      if (!cur.slug) return { slug: observedSlug, epoch: cur.epoch };
      if (cur.slug === observedSlug) return cur;
      return { slug: observedSlug, epoch: cur.epoch + 1 };
    });
  }, [observedSlug]);

  useEffect(() => {
    if (orgResetEpoch.epoch === 0) return;
    skipAutoPromoteIdRef.current = null;
    setAdding(false);
    setAddInitialMember(null);
    setPinnedEmployeeId(null);
    setScrollToStaffExpenses(false);
    setScrollToCommissions(false);
    setScrollToJobPayChanges(false);
    setScrollToCertificates(false);
    setScheduledChangesOpen(false);
    setMissingFilter('');
    setOnboardingFilter('');
    setActiveTab(initialTab);
  }, [orgResetEpoch.epoch, initialTab]);

  // Gate quick-tab and sub-panel state strictly on employeePeekOpen (peek.open), never peek.selectedId (#9330).
  useEffect(() => {
    if (!employeePeekOpen) {
      setPeekQuickTab('all');
      setProbationOpenEmployeeId(null);
      setOffboardingOpenEmployeeId(null);
      setContractsOpenEmployeeId(null);
    }
  }, [employeePeekOpen]);

  useEffect(() => {
    if (!pinnedEmployeeId) return;
    if (skipAutoPromoteIdRef.current === pinnedEmployeeId) return;
    if (!rows.some((r) => r.id === pinnedEmployeeId)) return;
    const id = pinnedEmployeeId;
    setPinnedEmployeeId(null);
    peek.openPeek(id, lastOpenerRef.current);
  }, [pinnedEmployeeId, rows, peek.openPeek]);

  useEffect(() => {
    if (readEmployeesSearchTarget().actionNew) {
      stripSearchParams(['action']);
    }
    const syncSearch = () => {
      if (typeof window === 'undefined' || typeof window.location?.search !== 'string') return;
      const currentSearch = window.location.search;
      if (currentSearch === lastAppliedSearchRef.current) return;
      lastAppliedSearchRef.current = currentSearch;
      const target = readEmployeesSearchTarget();
      if (target.actionNew) {
        closeEmployeePeek();
        setBulkOpen(false);
        setRenewalTarget(null);
        setAddInitialMember(null);
        setAdding(true);
        stripSearchParams(['action']);
      } else if (target.employeeId) {
        setAdding(false);
        setAddInitialMember(null);
        setBulkOpen(false);
        setRenewalTarget(null);
        setActiveTab('directory');
        openEmployeeDetail(target.employeeId, {
          probation: target.openProbation,
          offboarding: target.openOffboarding,
          contracts: target.openContracts,
          bumpFocus: true,
        });
      } else {
        const nextMissing = readInitialMissingFilter(currentSearch);
        const nextOnboarding = readInitialOnboardingFilter(currentSearch);
        setMissingFilter(nextMissing);
        setOnboardingFilter(nextOnboarding);
        if (nextMissing !== '' || nextOnboarding !== '') {
          setFocusFilter(readInitialFocus());
        }
        const nextTab = resolveEmployeesTabParam(currentSearch, initialTab);
        setActiveTab(nextTab);
        if (readsStaffExpensesSection(currentSearch)) {
          setScrollToStaffExpenses(true);
        }
        if (readsCommissionsSection(currentSearch)) {
          setScrollToCommissions(true);
        }
        if (readsJobPayChangesSection(currentSearch)) {
          setScrollToJobPayChanges(true);
        }
        if (readsCertificatesSection(currentSearch)) {
          setScrollToCertificates(true);
        }
        if (readsAppraisalsSection(currentSearch)) {
          setScrollToAppraisals(true);
        }
        setScheduledChangesOpen(readsScheduledChangesFilter(currentSearch));
      }
    };
    const unsubscribeRouter =
      typeof router?.subscribe === 'function' ? router.subscribe('onResolved', syncSearch) : undefined;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('popstate', syncSearch);
    }
    return () => {
      unsubscribeRouter?.();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('popstate', syncSearch);
      }
    };
  }, [router, stripSearchParams, openEmployeeDetail, closeEmployeePeek, initialTab]);

  const effectiveTab: HrEmployeesTab =
    !manager && (activeTab === 'approvals' || activeTab === 'records') ? 'directory' : activeTab;

  useEffect(() => {
    if (!scrollToStaffExpenses || !manager || effectiveTab !== 'approvals') return;
    if (typeof document === 'undefined') return;
    const el = document.getElementById('hr-staff-expenses-queue');
    if (!el) return;
    setScrollToStaffExpenses(false);
    if (typeof el.scrollIntoView === 'function') {
      const reduced =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    }
    if (typeof el.focus === 'function') {
      el.focus({ preventScroll: true });
    }
  }, [scrollToStaffExpenses, manager, effectiveTab]);

  useEffect(() => {
    if (!scrollToCommissions || !manager || effectiveTab !== 'approvals') return;
    if (typeof document === 'undefined') return;
    const el = document.getElementById('hr-sales-commission-workbench');
    if (!el) return;
    setScrollToCommissions(false);
    if (typeof el.scrollIntoView === 'function') {
      const reduced =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    }
    if (typeof el.focus === 'function') {
      el.focus({ preventScroll: true });
    }
  }, [scrollToCommissions, manager, effectiveTab]);

  useEffect(() => {
    if (!scrollToJobPayChanges || !manager || effectiveTab !== 'approvals') return;
    if (typeof document === 'undefined') return;
    const el = document.getElementById('hr-job-pay-changes-pending');
    if (!el) return;
    setScrollToJobPayChanges(false);
    el.scrollIntoView?.({ behavior: scrollBehavior(), block: 'start' });
    el.focus?.({ preventScroll: true });
  }, [scrollToJobPayChanges, manager, effectiveTab]);

  useEffect(() => {
    if (!scrollToCertificates || !manager || effectiveTab !== 'records') return;
    if (typeof document === 'undefined') return;
    const el = document.getElementById('hr-certificates-workspace');
    if (!el) return;
    setScrollToCertificates(false);
    scrollAndHighlightTarget(el, { focus: true });
  }, [scrollToCertificates, manager, effectiveTab]);

  useEffect(() => {
    if (!scrollToAppraisals || !manager || effectiveTab !== 'records') return;
    if (typeof document === 'undefined') return;
    const el = document.getElementById('hr-appraisal-cycles-panel');
    if (!el) return;
    setScrollToAppraisals(false);
    scrollAndHighlightTarget(el, { focus: true });
  }, [scrollToAppraisals, manager, effectiveTab]);
  const currentEmployeeId = deriveCurrentEmployeeId(commissionEmployees, currentUserId);
  const isSoleOwnerOpc =
    owner &&
    org.data !== undefined &&
    currentUserId !== null &&
    !members.some((m) => (m.role === 'owner' || m.role === 'admin') && m.userId !== currentUserId);
  const lifecycleCount = allRows.filter((row) => hasRenewalAlert(row)).length;
  const expiringCount = allRows.filter((row) => matchesFocusFilter(row, 'expiring')).length;
  const openRenewal = (employeeId: string, mode?: HrContractRenewalMode) => {
    setRenewalTarget(mode ? { employeeId, mode } : { employeeId });
  };
  const activeEmployeeCount = allRows.filter((r) => r.status === 'active').length;
  const linkSummary =
    linkSummaryQuery.data && !Array.isArray(linkSummaryQuery.data) ? linkSummaryQuery.data : null;
  const linkedUserIdsReady = !manager || linkSummary !== null;
  const linkedUserIds = new Set<string>(linkSummary ? linkSummary.linkedUserIds : []);
  const unlinkedMembers = linkedUserIdsReady
    ? members.filter((m) => m.role !== 'viewer' && !linkedUserIds.has(m.userId))
    : [];
  const canShowUnlinkedBanner = manager && linkedUserIdsReady && unlinkedMembers.length > 0;
  const isTrueZeroEmpty =
    !list.isPending &&
    !list.error &&
    allRows.length === 0 &&
    visibleDepartmentFilter === '' &&
    focusFilter === '' &&
    missingFilter === '' &&
    onboardingFilter === '' &&
    !showEnded &&
    pinnedEmployeeId === null &&
    (!manager || (linkSummary !== null && linkSummary.totalCount === 0));
  const renderUnlinkedMembersBanner = () => (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5 text-xs"
      data-testid="hr-unlinked-members-banner"
    >
      <span className="font-medium text-foreground">
        {t('unlinkedMembersBanner', { count: String(unlinkedMembers.length) })}
      </span>
      <div className="flex flex-wrap items-center gap-1.5">
        {unlinkedMembers.slice(0, 5).map((member) => (
          <Button
            key={member.userId}
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => openAddSheet(member)}
            data-testid={`hr-quick-add-member-${member.userId}`}
          >
            + {member.displayName?.trim() || member.email}
          </Button>
        ))}
        {unlinkedMembers.length > 5 && (
          <span className="text-xs text-muted-foreground" data-testid="hr-unlinked-members-overflow">
            {t('unlinkedMembersMore', { count: String(unlinkedMembers.length - 5) })}
          </span>
        )}
      </div>
    </div>
  );
  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={t('subtitleInfo')}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => {
                setBulkOpen(true);
              }}
              data-testid="hr-employee-bulk"
            >
              {t('bulkButton')}
            </Button>
            <Button
              className={PHONE_TARGET}
              onClick={() => {
                openAddSheet(null);
              }}
              data-testid="hr-employee-new"
            >
              {t('new')}
            </Button>
          </div>
        }
      />
      {org.isError && <LoadError error={org.error} refetch={org.refetch} isFetching={org.isFetching} />}
      {manager && (entitiesQuery.isError || entitiesQuery.error) && (
        <LoadError error={entitiesQuery.error} refetch={entitiesQuery.refetch} isFetching={entitiesQuery.isFetching} />
      )}
      {manager && (linkSummaryQuery.isError || linkSummaryQuery.error) && (
        <LoadError
          error={linkSummaryQuery.error}
          refetch={linkSummaryQuery.refetch}
          isFetching={linkSummaryQuery.isFetching}
        />
      )}

      {!isTrueZeroEmpty && (
        <StatStrip columns={4} data-testid="hr-employees-stat-strip">
          <StatCard
            density="compact"
            label={t('title')}
            value={f.number(activeEmployeeCount)}
          />
          <StatCard
            density="compact"
            label={t('departments.title')}
            value={f.number(activeDepartments.length)}
          />
          <StatCard
            density="compact"
            label={t('renewal.filterExpiringBtn')}
            value={f.number(expiringCount)}
            active={activeTab === 'directory' && focusFilter === 'expiring'}
            onClick={() => {
              startTransition(() => {
                setActiveTab('directory');
                setFocusFilter((cur) => (cur === 'expiring' ? '' : 'expiring'));
              });
            }}
          />
          <StatCard
            density="compact"
            label={t('tabs.directory')}
            value={f.number(rows.length)}
            active={
              activeTab === 'directory' &&
              focusFilter === '' &&
              visibleDepartmentFilter === '' &&
              missingFilter === '' &&
              onboardingFilter === ''
            }
            onClick={() => {
              stripSearchParams(['missing', 'onboarding']);
              startTransition(() => {
                setActiveTab('directory');
                setFocusFilter('');
                setDepartmentFilter('');
                setMissingFilter('');
                setOnboardingFilter('');
              });
            }}
          />
        </StatStrip>
      )}

      <Tabs
        value={effectiveTab}
        onValueChange={(next) => startTransition(() => setActiveTab(next as HrEmployeesTab))}
        className="space-y-6"
        data-testid="hr-employees-tabs"
      >
        <TabsList variant="line" className="w-full justify-start overflow-x-auto border-b border-border pb-1 print:hidden" aria-label={t('tabs.label')}>
          <TabsTrigger value="directory" className="flex-none px-3 max-md:min-h-11" data-testid="hr-employees-tab-directory">
            {t('tabs.directory')}
          </TabsTrigger>
          {manager && (
            <TabsTrigger value="records" className="flex-none px-3 max-md:min-h-11" data-testid="hr-employees-tab-records">
              {t('tabs.records')}
            </TabsTrigger>
          )}
          {manager && (
            <TabsTrigger value="approvals" className="flex-none px-3 max-md:min-h-11" data-testid="hr-employees-tab-approvals">
              {t('tabs.approvals')}
            </TabsTrigger>
          )}
          <TabsTrigger value="settings" className="flex-none px-3 max-md:min-h-11" data-testid="hr-employees-tab-settings">
            {t('tabs.settings')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="directory" className="space-y-6">
          {manager && scheduledChangesOpen && (
            <HrJobPayChangeQueue
              key={`scheduled-${(org.data?.slug ?? observedSlug) || 'default'}`}
              status="scheduled"
              employees={commissionEmployees}
              onOpenEmployee={(id) => openEmployeeDetail(id, { quickTab: 'timeline', bumpFocus: true })}
            />
          )}
          {(focusFilter !== '' || lifecycleCount > 0) && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/30 px-3 py-2 text-xs"
              data-testid="hr-employees-focus-banner"
            >
              <span className="text-foreground">
                {focusFilter === 'probation'
                  ? t('renewal.focusProbationActive')
                  : focusFilter === 'expiring'
                    ? t('renewal.focusExpiringActive')
                    : t('renewal.lifecycleAlertBanner', { count: String(lifecycleCount) })}
              </span>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant={focusFilter === 'probation' ? 'default' : 'outline'}
                  className={PHONE_TARGET}
                  aria-pressed={focusFilter === 'probation'}
                  onClick={() => startTransition(() => setFocusFilter((cur) => (cur === 'probation' ? '' : 'probation')))}
                  data-testid="hr-employees-filter-probation"
                >
                  {t('renewal.filterProbationBtn')}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={focusFilter === 'expiring' ? 'default' : 'outline'}
                  className={PHONE_TARGET}
                  aria-pressed={focusFilter === 'expiring'}
                  onClick={() => startTransition(() => setFocusFilter((cur) => (cur === 'expiring' ? '' : 'expiring')))}
                  data-testid="hr-employees-filter-expiring"
                >
                  {t('renewal.filterExpiringBtn')}
                </Button>
                {focusFilter !== '' && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className={PHONE_TARGET}
                    onClick={() => startTransition(() => setFocusFilter(''))}
                    data-testid="hr-employees-filter-clear"
                  >
                    {t('renewal.filterClearBtn')}
                  </Button>
                )}
              </div>
            </div>
          )}
          {!isTrueZeroEmpty && canShowUnlinkedBanner && renderUnlinkedMembersBanner()}
          <Card className="block gap-0 py-0 [&>div:last-child]:rounded-none [&>div:last-child]:border-0" data-testid="hr-employees-table-card">
            <FilterBar
              variant="embedded"
              data-testid="hr-employees-filter-bar"
              filters={
                <>
                  <div className="flex items-center gap-2">
                    <Label htmlFor="hr-emp-dept-filter" className="text-xs text-muted-foreground">
                      {t('departments.filterLabel')}
                    </Label>
                    <NativeSelect
                      id="hr-emp-dept-filter"
                      className={`max-w-full ${PHONE_SELECT_TARGET}`}
                      value={visibleDepartmentFilter}
                      onChange={(e) => {
                        const nextDept = e.target.value;
                        startTransition(() => setDepartmentFilter(nextDept));
                      }}
                      data-testid="hr-employee-dept-filter"
                    >
                      <NativeSelectOption value="">{t('departments.allDepartments')}</NativeSelectOption>
                      {departments.map((d) => (
                        <NativeSelectOption key={d.id} value={d.id}>
                          {formatDepartmentFilterOptionLabel(d, entities, t('departments.archivedBadge'))}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                  <label className="flex min-h-11 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                    <Checkbox
                      checked={showEnded}
                      onCheckedChange={(checked) => setShowEnded(Boolean(checked))}
                    />
                    {t('showEnded')}
                  </label>
                  <div
                    className="flex flex-wrap items-center gap-1.5"
                    role="group"
                    aria-label={t('completeness.filterAria')}
                    data-testid="hr-employees-completeness-filters"
                  >
                    <Button
                      type="button"
                      size="xs"
                      variant={missingFilter === '' && onboardingFilter === '' ? 'default' : 'outline'}
                      className={PHONE_TARGET}
                      aria-pressed={missingFilter === '' && onboardingFilter === ''}
                      onClick={() => {
                        stripSearchParams(['missing', 'onboarding']);
                        startTransition(() => {
                          setMissingFilter('');
                          setOnboardingFilter('');
                        });
                      }}
                      data-testid="hr-filter-chip-all"
                    >
                      {t('completeness.filters.all')}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={missingFilter === 'payroll_blocking' ? 'default' : 'outline'}
                      className={PHONE_TARGET}
                      aria-pressed={missingFilter === 'payroll_blocking'}
                      onClick={() => {
                        stripSearchParams(['missing', 'onboarding']);
                        startTransition(() => {
                          setOnboardingFilter('');
                          setMissingFilter((cur) => (cur === 'payroll_blocking' ? '' : 'payroll_blocking'));
                        });
                      }}
                      data-testid="hr-filter-chip-payroll-blocking"
                    >
                      {t('completeness.filters.payroll_blocking')}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={missingFilter === 'docs' ? 'default' : 'outline'}
                      className={PHONE_TARGET}
                      aria-pressed={missingFilter === 'docs'}
                      onClick={() => {
                        stripSearchParams(['missing', 'onboarding']);
                        startTransition(() => {
                          setOnboardingFilter('');
                          setMissingFilter((cur) => (cur === 'docs' ? '' : 'docs'));
                        });
                      }}
                      data-testid="hr-filter-chip-docs"
                    >
                      {t('completeness.filters.docs')}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={onboardingFilter === 'submitted' ? 'default' : 'outline'}
                      className={PHONE_TARGET}
                      aria-pressed={onboardingFilter === 'submitted'}
                      onClick={() => {
                        stripSearchParams(['missing', 'onboarding']);
                        startTransition(() => {
                          setMissingFilter('');
                          setOnboardingFilter((cur) => (cur === 'submitted' ? '' : 'submitted'));
                        });
                      }}
                      data-testid="hr-filter-chip-submitted"
                    >
                      {t('completeness.filters.submitted')}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={missingFilter === 'complete' ? 'default' : 'outline'}
                      className={PHONE_TARGET}
                      aria-pressed={missingFilter === 'complete'}
                      onClick={() => {
                        stripSearchParams(['missing', 'onboarding']);
                        startTransition(() => {
                          setOnboardingFilter('');
                          setMissingFilter((cur) => (cur === 'complete' ? '' : 'complete'));
                        });
                      }}
                      data-testid="hr-filter-chip-complete"
                    >
                      {t('completeness.filters.complete')}
                    </Button>
                    {manager && (
                      <Button
                        type="button"
                        size="xs"
                        variant={scheduledChangesOpen ? 'default' : 'outline'}
                        className={PHONE_TARGET}
                        aria-pressed={scheduledChangesOpen}
                        onClick={() => {
                          stripSearchParams(['filter']);
                          setScheduledChangesOpen((cur) => !cur);
                        }}
                        data-testid="hr-filter-chip-scheduled-changes"
                      >
                        {t('jobPayChange.queue.scheduled.title')}
                      </Button>
                    )}
                  </div>
                </>
              }
              hasActiveFilters={
                visibleDepartmentFilter !== '' ||
                focusFilter !== '' ||
                missingFilter !== '' ||
                onboardingFilter !== '' ||
                scheduledChangesOpen ||
                showEnded
              }
              onClearAll={() => {
                setShowEnded(false);
                setScheduledChangesOpen(false);
                stripSearchParams(['missing', 'onboarding', 'filter']);
                startTransition(() => {
                  setDepartmentFilter('');
                  setFocusFilter('');
                  setMissingFilter('');
                  setOnboardingFilter('');
                });
              }}
              clearLabel={t('renewal.filterClearBtn')}
            />
            {list.isPending ? (
              <div className="p-4">
                <HrDataTableSkeleton columns={6} rows={5} testId="hr-employees-list-skeleton" />
              </div>
            ) : list.error ? (
              <div className="p-4">
                <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />
              </div>
            ) : rows.length === 0 ? (
              isTrueZeroEmpty ? (
                <div className="space-y-4 p-6" data-testid="hr-employees-zero-onboarding">
                  <Empty
                    title={t('empty')}
                    hint={canShowUnlinkedBanner ? t('emptyOnboardingHint') : t('emptyHint')}
                    action={
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        <Button type="button" className={PHONE_TARGET} onClick={() => openAddSheet(null)} data-testid="hr-employee-empty-new">
                          {t('new')}
                        </Button>
                        <Button type="button" variant="outline" className={PHONE_TARGET} onClick={() => setBulkOpen(true)} data-testid="hr-employee-empty-bulk">
                          {t('bulkButton')}
                        </Button>
                      </div>
                    }
                  />
                  {canShowUnlinkedBanner && renderUnlinkedMembersBanner()}
                </div>
              ) : (
                <div className="p-4">
                  <Empty
                    title={t('empty')}
                    hint={t('emptyHint')}
                    action={
                      <Button type="button" className={PHONE_TARGET} onClick={() => openAddSheet(null)} data-testid="hr-employee-empty-new">
                        {t('new')}
                      </Button>
                    }
                    compact
                  />
                </div>
              )
            ) : (
              <div ref={directoryListRef} className="[&>div]:rounded-none [&>div]:border-0">
                <DataTable
                  stacked
                  head={
                    isGlobalOrg
                      ? [t('name'), t('departmentAndTitle'), t('contractType'), t('baseWage', { currency: pageCurrency }), '']
                      : [t('name'), t('departmentAndTitle'), t('contractType'), t('region'), t('baseWage', { currency: pageCurrency }), '']
                  }
                  numeric={isGlobalOrg ? [3] : [4]}
                >
                  {rows.map((r) => {
                    const deptLabel = [r.departmentName, r.jobTitle].filter(Boolean).join(' - ');
                    const showQuickRenew = hasRenewalAlert(r);
                    const quickMode: HrContractRenewalMode = r.contractAlerts.some((a) => a.code === 'probation_ending_soon')
                      ? 'probation_conversion'
                      : 'contract_renewal';
                    const selected = employeePeekOpen && activeEmployeeId === r.id;
                    return (
                      <TableRow
                        key={r.id}
                        data-testid="hr-employee-row"
                        data-peek-row={r.id}
                        data-selected={selected ? 'true' : undefined}
                        tabIndex={0}
                        onClick={(event) => {
                          if (isInteractiveRowTarget(event.target)) return;
                          skipAutoPromoteIdRef.current = null;
                          const trigger = event.currentTarget.querySelector<HTMLElement>(`[data-peek-trigger="${r.id}"]`);
                          lastOpenerRef.current = trigger ?? event.currentTarget;
                          setPinnedEmployeeId(null);
                          setPeekQuickTab('all');
                          setProbationOpenEmployeeId(null);
                          setOffboardingOpenEmployeeId(null);
                          setContractsOpenEmployeeId(null);
                          peek.onRowClick(r.id, event);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && event.target === event.currentTarget) {
                            event.preventDefault();
                            openEmployeeDetail(r.id, { trigger: event.currentTarget });
                          }
                        }}
                        className={cn(
                          'cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring',
                          selected && 'bg-primary/5 shadow-[inset_2px_0_0_var(--primary)]',
                        )}
                      >
                        <TableCell data-label={t('name')}>
                          {r.displayName}
                          {r.status === 'ended' && (
                            <Badge className="ml-2" variant="secondary">
                              {t('ended')}
                            </Badge>
                          )}
                          <ContractAlertBadges alerts={r.contractAlerts} />
                          {(r.completenessTotal !== undefined && r.completenessTotal > 0) ||
                          (r.payrollBlockingMissing && r.payrollBlockingMissing.length > 0) ||
                          r.latestSelfOnboardingStatus === 'submitted' ? (
                            <div className="mt-1 flex flex-wrap items-center gap-1" data-testid="hr-employee-completeness-badges">
                              {r.completenessTotal !== undefined && r.completenessTotal > 0 && (
                                <Badge
                                  variant={(r.completenessDone ?? 0) >= r.completenessTotal ? 'secondary' : 'outline'}
                                  className="tabular-nums"
                                  aria-label={t('completeness.badgeAria', {
                                    done: String(r.completenessDone ?? 0),
                                    total: String(r.completenessTotal),
                                  })}
                                  data-testid="hr-employee-completeness-badge"
                                >
                                  {r.completenessDone ?? 0}/{r.completenessTotal}
                                </Badge>
                              )}
                              {r.payrollBlockingMissing && r.payrollBlockingMissing.length > 0 && (
                                <Badge
                                  variant="destructive"
                                  aria-label={t('completeness.payrollBlockerDetail', {
                                    fields: r.payrollBlockingMissing.map((k) => t(`completeness.fields.${k}`)).join(', '),
                                  })}
                                  data-testid="hr-employee-payroll-blocker-badge"
                                >
                                  {t('completeness.payrollBlocker')}
                                </Badge>
                              )}
                              {r.latestSelfOnboardingStatus === 'submitted' && (
                                <Badge variant="warning" data-testid="hr-employee-pending-review-badge">
                                  {t('completeness.pendingReview')}
                                </Badge>
                              )}
                            </div>
                          ) : null}
                        </TableCell>
                        <TableCell data-label={t('departmentAndTitle')} data-testid="hr-employee-dept-cell">
                          {deptLabel || '-'}
                        </TableCell>
                        <TableCell data-label={t('contractType')}>{r.current ? t(`contracts.${r.current.contractType}`) : '-'}</TableCell>
                        {!isGlobalOrg && (
                          <TableCell data-label={t('region')}>{r.current ? t('regionOption', { region: r.current.region }) : '-'}</TableCell>
                        )}
                        <TableCell data-label={t('baseWage', { currency: pageCurrency })} className={NUM}>
                          {r.current ? <MoneyText>{formatPaySummary(t, f, r.current)}</MoneyText> : '-'}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="inline-flex flex-wrap items-center justify-end gap-1">
                            {showQuickRenew && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="max-md:min-h-11"
                                onClick={() => openRenewal(r.id, quickMode)}
                                data-testid="hr-employee-quick-renew"
                              >
                                {t('renewal.quickBtn')}
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="sm"
                              className={`${PHONE_TARGET} max-md:min-w-11`}
                              data-peek-trigger={r.id}
                              onClick={(event) => openEmployeeDetail(r.id, { trigger: event.currentTarget })}
                              data-testid="hr-employee-open"
                            >
                              {t('open')}
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </DataTable>
                <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground" data-testid="hr-employees-peek-hint">
                  {t('peek.keyboardHint')}
                </p>
              </div>
            )}
          </Card>
          {manager && !isTrueZeroEmpty && (
            <BelowFoldSection minHeightPx={560}>
              <HrActionFeedPanel
                entities={entities}
                onFocusSelect={(focus) => startTransition(() => setFocusFilter(focus))}
                onDirectoryFilterSelect={(filter) =>
                  startTransition(() => {
                    setActiveTab('directory');
                    setFocusFilter('');
                    setMissingFilter(filter.missing ?? '');
                    setOnboardingFilter(filter.onboarding ?? '');
                  })
                }
              />
            </BelowFoldSection>
          )}
          {manager && !isTrueZeroEmpty && (
            <BelowFoldSection minHeightPx={480}>
              <HrProbationQueuePanel
                entities={entities}
                onReviewEmployee={(empId) => {
                  openEmployeeDetail(empId, { probation: true, bumpFocus: true });
                }}
              />
            </BelowFoldSection>
          )}
          {manager && !isTrueZeroEmpty && (
            <BelowFoldSection minHeightPx={480}>
              <HrContractLifecyclePanel
                entities={entities}
                onHandleEmployee={(empId) => {
                  openEmployeeDetail(empId, { contracts: true, bumpFocus: true });
                }}
              />
            </BelowFoldSection>
          )}
          {manager && !isTrueZeroEmpty && (
            <BelowFoldSection minHeightPx={760}>
              <HrContractConversionHubPanel
                entities={entities}
                focus={focusFilter}
                onInspectEmployee={(empId) => {
                  openEmployeeDetail(empId, { contracts: true, bumpFocus: true });
                }}
              />
            </BelowFoldSection>
          )}
          {manager && !isTrueZeroEmpty && (
            <BelowFoldSection minHeightPx={680}>
              <HrOffboardingPackCard
                orgSlug={org.data?.slug ?? ''}
                onSettled={() => refresh()}
              />
            </BelowFoldSection>
          )}
          {manager && !isTrueZeroEmpty && (
            <BelowFoldSection minHeightPx={760}>
              <HrOffboardingHubPanel
                entities={entities}
                onInspectEmployee={(empId) => {
                  openEmployeeDetail(empId, { offboarding: true, bumpFocus: true });
                }}
              />
            </BelowFoldSection>
          )}
          {manager && !isTrueZeroEmpty && (
            <BelowFoldSection minHeightPx={520}>
              <HrTeamDirectoryWorkspace mode="manager" entities={entities} />
            </BelowFoldSection>
          )}
        </TabsContent>

        {manager && (
          <TabsContent value="records" className="space-y-6">
            <HrEmployeeDocumentsWorkspace employees={commissionEmployeesQuery.data ?? allRows} entities={entities} />
            <HrCertificatesWorkspace
              key={`certs-${(org.data?.slug ?? observedSlug) || 'default'}`}
              employees={commissionEmployeesQuery.data ?? allRows}
              entities={entities}
              departments={activeDepartments}
              orgSlug={observedSlug}
            />
            <HrAssetsLedgerPanel
              onOpenEmployee={(id) => {
                openEmployeeDetail(id, { bumpFocus: true });
                setActiveTab('directory');
              }}
            />
            <HrRecognitionDisciplineWorkspace employees={commissionEmployeesQuery.data ?? allRows} entities={entities} />
            <HrAppraisalCyclesPanel
              entities={entities}
              orgSlug={org.data?.slug ?? observedSlug}
              orgName={org.data?.name ?? null}
              orgTaxCode={org.data?.taxCode ?? null}
              orgAddress={org.data?.address ?? null}
              signEnabled={signEnabled}
            />
            <HrOkrPanel mode="manager" slug={org.data?.slug ?? observedSlug} />
            <HrOneOnOnePanel mode="manager" />
          </TabsContent>
        )}

        {manager && (
          <TabsContent value="approvals" className="space-y-6">
            <HrJobPayChangeQueue
              key={`changes-${(org.data?.slug ?? observedSlug) || 'default'}`}
              status="pending_approval"
              employees={commissionEmployees}
              onOpenEmployee={(id) => {
                setActiveTab('directory');
                openEmployeeDetail(id, { quickTab: 'timeline', bumpFocus: true });
              }}
            />
            <LeaveApprovalQueue />
            <DependentRequestQueue />
            <HrOnboardingReviewQueue />
            <HrOvertimeReviewQueue />
            <HrStage6bApprovalQueues
              key={(org.data?.slug ?? observedSlug) || 'default'}
              entities={entities}
              orgSlug={org.data?.slug ?? observedSlug}
            />
            <HrSalesCommissionWorkbench
              key={`comm-${(org.data?.slug ?? observedSlug) || 'default'}`}
              entities={entities}
              departments={activeDepartments}
              employees={commissionEmployees}
              currentUserId={currentUserId}
              currentEmployeeId={currentEmployeeId}
              isSoleOwnerOpc={isSoleOwnerOpc}
            />
            <HrStage11cAdminQueues signEnabled={signEnabled} entities={entities} orgName={org.data?.name ?? null} />
          </TabsContent>
        )}

        <TabsContent value="settings" className="space-y-6">
          <DepartmentsSection
            departments={departments}
            entities={entities}
            members={members}
            showArchived={showArchivedDepartments}
            onShowArchivedChange={(next) => {
              setShowArchivedDepartments(next);
              if (!next && departmentFilter !== '' && !activeDepartments.some((d) => d.id === departmentFilter)) {
                setDepartmentFilter('');
              }
            }}
            loading={deptList.isPending}
            error={deptList.error}
          />
          {manager && <HrPulseAdminPanel departments={activeDepartments} />}
          {manager && <HrChatSettingsPanel canManage={true} />}
        </TabsContent>
      </Tabs>

      <HrEmployeePeekSheet
        open={employeePeekOpen}
        peek={peek}
        employeeId={activeEmployeeId}
        summary={activeEmployeeSummary}
        owner={owner}
        departments={activeDepartments}
        entities={entities}
        members={members}
        orgName={org.data?.name ?? null}
        orgTaxCode={org.data?.taxCode ?? null}
        orgAddress={org.data?.address ?? null}
        orgSlug={observedSlug}
        isGlobalOrg={isGlobalOrg}
        quickTab={peekQuickTab}
        onQuickTabChange={setPeekQuickTab}
        onOpenRenewal={openRenewal}
        initialProbationOpen={probationOpenEmployeeId !== null && probationOpenEmployeeId === activeEmployeeId}
        initialOffboardingOpen={offboardingOpenEmployeeId !== null && offboardingOpenEmployeeId === activeEmployeeId}
        initialContractsOpen={contractsOpenEmployeeId !== null && contractsOpenEmployeeId === activeEmployeeId}
        focusHeadingTick={detailFocusTick}
        onEmployeeEnded={handleEmployeeEnded}
        onClose={closeEmployeePeek}
      />

      <Sheet
        open={adding}
        onOpenChange={(next) => {
          setAdding(next);
          if (!next) setAddInitialMember(null);
        }}
      >
        <SheetContent
          side="right"
          className="sm:max-w-2xl"
          closeLabel={tc('close')}
          initialFocus={addNameRef}
          data-testid="hr-employee-form"
          aria-label={t('newTitle')}
        >
          {adding && (
            <AddForm
              key={addInitialMember?.userId ?? 'blank'}
              inSheet
              nameInputRef={addNameRef}
              departments={activeDepartments}
              entities={entities}
              members={members}
              linkedUserIds={linkedUserIds}
              memberLinksLoaded={linkedUserIdsReady}
              initialMember={addInitialMember}
              isGlobalOrg={isGlobalOrg}
              orgSlug={observedSlug}
              onClose={closeAddSheet}
              onSaved={() => {
                closeAddSheet();
                setActiveTab('directory');
              }}
            />
          )}
        </SheetContent>
      </Sheet>

      <Sheet open={bulkOpen} onOpenChange={setBulkOpen}>
        <SheetContent
          side="right"
          className="sm:max-w-3xl"
          closeLabel={tc('close')}
          data-testid="hr-employee-bulk-modal"
          aria-label={t('bulk.title')}
        >
          {bulkOpen && (
            <HrEmployeeBulkModal
              inSheet
              entities={entities}
              onClose={() => setBulkOpen(false)}
              onImported={async () => {
                await refresh();
                setActiveTab('directory');
              }}
            />
          )}
        </SheetContent>
      </Sheet>

      {renewalTarget !== null && (
        <HrContractRenewalDrawer
          open={true}
          employeeId={renewalTarget.employeeId}
          {...(renewalTarget.mode ? { initialMode: renewalTarget.mode } : {})}
          signEnabled={signEnabled}
          entities={entities}
          orgName={org.data?.name ?? null}
          orgTaxCode={org.data?.taxCode ?? null}
          orgAddress={org.data?.address ?? null}
          onClose={() => setRenewalTarget(null)}
        />
      )}
    </PageCanvas>
  );
}
