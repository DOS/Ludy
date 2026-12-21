// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38A S38A-3 (#9863): Branch (work location) & shift staffing-target management drawer.
// Wired to `hr.workLocations.*` and `hr.shifts.staffingTargets.*`; supports zero-setup single-location SMEs expanding to branches.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  HrShiftStaffingTargetView,
  HrShiftTemplateView,
  HrWorkLocationView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { memberOptionLabel, type OrgMemberOption } from './hr/hr-employee-peek-sheet.tsx';
import { Empty, ErrorText } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const PHONE_SELECT = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const DAYS_OF_WEEK = [1, 2, 3, 4, 5, 6, 0] as const;
const DAY_KEYS = ['d0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6'] as const;
type DayKey = (typeof DAY_KEYS)[number];

function dayKeyForDow(dow: number): DayKey {
  return DAY_KEYS[dow] ?? 'd1';
}

export interface HrWorkLocationsDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  legalEntityId?: string | undefined;
  templates: readonly HrShiftTemplateView[];
  departments: readonly { id: string; name: string }[];
  canManageOrgRoster: boolean;
  manageableLocationIds?: readonly string[];
  initialTab?: 'branches' | 'targets';
  onArchivedLocation?: (locationId: string) => void;
  onChanged?: () => Promise<void> | void;
}

export function HrWorkLocationsDrawer({
  open,
  onOpenChange,
  legalEntityId,
  templates,
  departments,
  canManageOrgRoster,
  manageableLocationIds = [],
  initialTab = 'branches',
  onArchivedLocation,
  onChanged,
}: HrWorkLocationsDrawerProps) {
  const t = useTranslations('hrAttendance.shifts.branchDrawer');
  const tCommon = useTranslations('common');

  const [tab, setTab] = useState<'branches' | 'targets'>(initialTab);

  // Branch form state
  const [editingLocation, setEditingLocation] = useState<HrWorkLocationView | null>(null);
  const [locCode, setLocCode] = useState('');
  const [locName, setLocName] = useState('');
  const [locAddress, setLocAddress] = useState('');
  const [locManagerUserId, setLocManagerUserId] = useState('');

  // Staffing target form state
  const [editingTarget, setEditingTarget] = useState<HrShiftStaffingTargetView | null>(null);
  const [targetLocationId, setTargetLocationId] = useState('');
  const [targetDeptId, setTargetDeptId] = useState('');
  const [targetTemplateId, setTargetTemplateId] = useState(() => templates[0]?.id ?? '');
  const [targetDayOfWeek, setTargetDayOfWeek] = useState('');
  const [targetMinHeadcount, setTargetMinHeadcount] = useState('1');
  const [targetHeadcount, setTargetHeadcount] = useState('2');

  const locationsQ = useQuery({
    ...orpc.hr.workLocations.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        includeArchived: false,
      },
    }),
    enabled: open,
    staleTime: 15_000,
  });

  const targetsQ = useQuery({
    ...orpc.hr.shifts.staffingTargets.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        includeArchived: false,
      },
    }),
    enabled: open,
    staleTime: 15_000,
  });

  const orgQ = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: open && canManageOrgRoster,
    staleTime: 30_000,
  });

  const locations: readonly HrWorkLocationView[] = locationsQ.data?.locations ?? [];
  const targetLocations: readonly HrWorkLocationView[] = canManageOrgRoster
    ? locations
    : locations.filter((l) => manageableLocationIds.includes(l.id));
  const targets: readonly HrShiftStaffingTargetView[] = targetsQ.data?.targets ?? [];
  const members: readonly OrgMemberOption[] = (orgQ.data?.members ?? []).filter(
    (m: OrgMemberOption) => m.role !== 'viewer',
  );

  const refreshAll = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.hr.workLocations.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.hr.shifts.key() });
    await onChanged?.();
  };

  const resetLocationForm = () => {
    setEditingLocation(null);
    setLocCode('');
    setLocName('');
    setLocAddress('');
    setLocManagerUserId('');
  };

  const resetTargetForm = () => {
    setEditingTarget(null);
    setTargetLocationId(canManageOrgRoster ? '' : (targetLocations[0]?.id ?? ''));
    setTargetDeptId('');
    setTargetTemplateId(templates[0]?.id ?? '');
    setTargetDayOfWeek('');
    setTargetMinHeadcount('1');
    setTargetHeadcount('2');
  };

  const createLocationMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.workLocations.create>[0]) =>
      client.hr.workLocations.create(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      resetLocationForm();
      toast(t('toastBranchSaved'), 'success');
      await refreshAll();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const updateLocationMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.workLocations.update>[0]) =>
      client.hr.workLocations.update(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      resetLocationForm();
      toast(t('toastBranchSaved'), 'success');
      await refreshAll();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const setManagerMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.workLocations.setManager>[0]) =>
      client.hr.workLocations.setManager(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(t('toastManagerUpdated'), 'success');
      await refreshAll();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const archiveLocationMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.workLocations.archive>[0]) =>
      client.hr.workLocations.archive(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      onArchivedLocation?.(vars.locationId);
      toast(t('toastBranchArchived'), 'success');
      await refreshAll();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const upsertTargetMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.staffingTargets.upsert>[0]) =>
      client.hr.shifts.staffingTargets.upsert(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      resetTargetForm();
      toast(t('toastTargetSaved'), 'success');
      await refreshAll();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const archiveTargetMut = useMutation({
    mutationFn: (vars: Parameters<typeof client.hr.shifts.staffingTargets.archive>[0]) =>
      client.hr.shifts.staffingTargets.archive(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(t('toastTargetArchived'), 'success');
      await refreshAll();
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const handleBranchSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleanCode = locCode.trim();
    const cleanName = locName.trim();
    const cleanAddress = locAddress.trim() || null;
    if (!cleanCode || !cleanName) return;

    if (editingLocation) {
      updateLocationMut.mutate({
        locationId: editingLocation.id,
        code: cleanCode,
        name: cleanName,
        address: cleanAddress,
      });
    } else {
      createLocationMut.mutate({
        ...(legalEntityId ? { legalEntityId } : {}),
        code: cleanCode,
        name: cleanName,
        address: cleanAddress,
        managerUserId: locManagerUserId || null,
      });
    }
  };

  const openEditLocation = (loc: HrWorkLocationView) => {
    setEditingLocation(loc);
    setLocCode(loc.code);
    setLocName(loc.name);
    setLocAddress(loc.address ?? '');
    setLocManagerUserId(loc.managerUserId ?? '');
  };

  const openEditTarget = (target: HrShiftStaffingTargetView) => {
    setEditingTarget(target);
    setTargetLocationId(target.workLocationId ?? '');
    setTargetDeptId(target.departmentId ?? '');
    setTargetTemplateId(target.shiftTemplateId);
    setTargetDayOfWeek(target.dayOfWeek === null ? '' : String(target.dayOfWeek));
    setTargetMinHeadcount(String(target.minHeadcount));
    setTargetHeadcount(String(target.targetHeadcount));
  };

  const minVal = Math.max(0, Math.floor(Number(targetMinHeadcount) || 0));
  const targetVal = Math.max(0, Math.floor(Number(targetHeadcount) || 0));
  const headcountInvalid = targetVal < minVal;
  const effectiveTemplateId = targetTemplateId || templates[0]?.id || '';
  const effectiveTargetLocationId = canManageOrgRoster
    ? targetLocationId
    : targetLocationId && targetLocations.some((l) => l.id === targetLocationId)
      ? targetLocationId
      : (targetLocations[0]?.id ?? '');

  const handleTargetSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!effectiveTemplateId || headcountInvalid) return;
    if (!canManageOrgRoster && !effectiveTargetLocationId) return;
    const parsedDow = targetDayOfWeek === '' ? null : Number(targetDayOfWeek);
    upsertTargetMut.mutate({
      ...(editingTarget ? { targetId: editingTarget.id } : {}),
      ...(legalEntityId ? { legalEntityId } : {}),
      workLocationId: effectiveTargetLocationId || null,
      departmentId: targetDeptId || null,
      shiftTemplateId: effectiveTemplateId,
      dayOfWeek: parsedDow,
      minHeadcount: minVal,
      targetHeadcount: targetVal,
    });
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        closeLabel={tCommon('close')}
        className="sm:max-w-xl"
        data-testid="hr-work-locations-drawer"
      >
        <SheetHeader>
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('description')}</SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4">
          <SegmentedControl
            size="sm"
            value={tab}
            onValueChange={(next) => setTab(next === 'targets' ? 'targets' : 'branches')}
            aria-label={t('tabsAria')}
            className="w-full"
            data-testid="hr-work-locations-drawer-tabs"
          >
            <SegmentedControlItem
              value="branches"
              className={`flex-1 ${PHONE_TARGET}`}
              data-testid="hr-work-locations-tab-branches"
            >
              {t('branchesTab', { count: String(locations.length) })}
            </SegmentedControlItem>
            <SegmentedControlItem
              value="targets"
              className={`flex-1 ${PHONE_TARGET}`}
              data-testid="hr-work-locations-tab-targets"
            >
              {t('targetsTab', { count: String(targets.length) })}
            </SegmentedControlItem>
          </SegmentedControl>

          {tab === 'branches' ? (
            <div className="space-y-4" data-testid="hr-work-locations-branches-pane">
              {canManageOrgRoster && (
                <form
                  onSubmit={handleBranchSubmit}
                  className="space-y-3 rounded-lg border border-border bg-muted/30 p-3"
                  data-testid="hr-work-location-form"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-medium text-foreground">
                      {editingLocation ? t('editBranchTitle') : t('newBranchTitle')}
                    </h3>
                    {editingLocation && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={PHONE_TARGET}
                        onClick={resetLocationForm}
                      >
                        {t('cancelEditBtn')}
                      </Button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor="hr-branch-code">{t('codeLabel')}</Label>
                      <Input
                        id="hr-branch-code"
                        value={locCode}
                        onChange={(e) => setLocCode(e.target.value)}
                        placeholder={t('codePlaceholder')}
                        maxLength={32}
                        required
                        className={PHONE_TARGET}
                        data-testid="hr-branch-code-input"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="hr-branch-name">{t('nameLabel')}</Label>
                      <Input
                        id="hr-branch-name"
                        value={locName}
                        onChange={(e) => setLocName(e.target.value)}
                        placeholder={t('namePlaceholder')}
                        maxLength={120}
                        required
                        className={PHONE_TARGET}
                        data-testid="hr-branch-name-input"
                      />
                    </div>
                    <div className="space-y-1 sm:col-span-2">
                      <Label htmlFor="hr-branch-address">{t('addressLabel')}</Label>
                      <Input
                        id="hr-branch-address"
                        value={locAddress}
                        onChange={(e) => setLocAddress(e.target.value)}
                        placeholder={t('addressPlaceholder')}
                        maxLength={300}
                        className={PHONE_TARGET}
                        data-testid="hr-branch-address-input"
                      />
                    </div>
                    {!editingLocation && members.length > 0 && (
                      <div className="space-y-1 sm:col-span-2">
                        <Label htmlFor="hr-branch-manager">{t('managerLabel')}</Label>
                        <div className={PHONE_SELECT}>
                          <NativeSelect
                            id="hr-branch-manager"
                            value={locManagerUserId}
                            onChange={(e) => setLocManagerUserId(e.target.value)}
                            className="w-full"
                            data-testid="hr-branch-manager-select"
                          >
                            <NativeSelectOption value="">{t('noManagerOption')}</NativeSelectOption>
                            {members.map((m) => (
                              <NativeSelectOption key={m.userId} value={m.userId}>
                                {memberOptionLabel(m)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>
                      </div>
                    )}
                  </div>
                  {(createLocationMut.error || updateLocationMut.error) && (
                    <ErrorText>{errorMessage(createLocationMut.error ?? updateLocationMut.error)}</ErrorText>
                  )}
                  <Button
                    type="submit"
                    size="sm"
                    className={PHONE_TARGET}
                    loading={createLocationMut.isPending || updateLocationMut.isPending}
                    disabled={!locCode.trim() || !locName.trim()}
                    data-testid="hr-branch-save-btn"
                  >
                    {editingLocation ? t('updateBranchBtn') : t('createBranchBtn')}
                  </Button>
                </form>
              )}

              {locationsQ.error && <ErrorText>{errorMessage(locationsQ.error)}</ErrorText>}
              {archiveLocationMut.error && <ErrorText>{errorMessage(archiveLocationMut.error)}</ErrorText>}
              {setManagerMut.error && <ErrorText>{errorMessage(setManagerMut.error)}</ErrorText>}

              {locations.length === 0 ? (
                <Empty title={t('emptyBranchesTitle')} hint={t('emptyBranchesHint')} />
              ) : (
                <div className="divide-y divide-border rounded-lg border border-border bg-card" data-testid="hr-branch-list">
                  {locations.map((loc) => (
                    <div
                      key={loc.id}
                      className="space-y-2 p-3 text-sm"
                      data-testid={`hr-branch-row-${loc.id}`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="outline">{loc.code}</Badge>
                            <span className="font-medium text-foreground">{loc.name}</span>
                          </div>
                          {loc.address && (
                            <p className="text-xs text-muted-foreground">{loc.address}</p>
                          )}
                          <p className="text-xs text-muted-foreground">
                            {t('managerPrefix')}: {loc.managerName ?? t('noManagerOption')}
                          </p>
                        </div>
                        {canManageOrgRoster && (
                          <div className="flex flex-wrap items-center gap-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className={PHONE_TARGET}
                              onClick={() => openEditLocation(loc)}
                              data-testid={`hr-branch-edit-${loc.id}`}
                            >
                              {t('editBtn')}
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className={PHONE_TARGET}
                              loading={
                                archiveLocationMut.isPending &&
                                archiveLocationMut.variables?.locationId === loc.id
                              }
                              disabled={archiveLocationMut.isPending}
                              onClick={() => archiveLocationMut.mutate({ locationId: loc.id })}
                              data-testid={`hr-branch-archive-${loc.id}`}
                            >
                              {t('archiveBtn')}
                            </Button>
                          </div>
                        )}
                      </div>
                      {canManageOrgRoster && members.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <Label htmlFor={`hr-branch-mgr-${loc.id}`} className="text-xs text-muted-foreground">
                            {t('assignManagerLabel')}
                          </Label>
                          <div className={`min-w-44 flex-1 ${PHONE_SELECT}`}>
                            <NativeSelect
                              id={`hr-branch-mgr-${loc.id}`}
                              value={loc.managerUserId ?? ''}
                              disabled={setManagerMut.isPending}
                              onChange={(e) =>
                                setManagerMut.mutate({
                                  locationId: loc.id,
                                  managerUserId: e.target.value || null,
                                })
                              }
                              className="w-full"
                              data-testid={`hr-branch-manager-${loc.id}`}
                            >
                              <NativeSelectOption value="">{t('noManagerOption')}</NativeSelectOption>
                              {members.map((m) => (
                                <NativeSelectOption key={m.userId} value={m.userId}>
                                  {memberOptionLabel(m)}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4" data-testid="hr-work-locations-targets-pane">
              {templates.length === 0 ? (
                <Empty title={t('noTemplatesForTargetTitle')} hint={t('noTemplatesForTargetHint')} />
              ) : (
                <form
                  onSubmit={handleTargetSubmit}
                  className="space-y-3 rounded-lg border border-border bg-muted/30 p-3"
                  data-testid="hr-staffing-target-form"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-medium text-foreground">
                      {editingTarget ? t('editTargetTitle') : t('newTargetTitle')}
                    </h3>
                    {editingTarget && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={PHONE_TARGET}
                        onClick={resetTargetForm}
                      >
                        {t('cancelEditBtn')}
                      </Button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {targetLocations.length > 0 && (
                      <div className="space-y-1">
                        <Label htmlFor="hr-target-location">{t('targetBranchLabel')}</Label>
                        <div className={PHONE_SELECT}>
                          <NativeSelect
                            id="hr-target-location"
                            value={effectiveTargetLocationId}
                            onChange={(e) => setTargetLocationId(e.target.value)}
                            className="w-full"
                            data-testid="hr-target-location-select"
                          >
                            {canManageOrgRoster && (
                              <NativeSelectOption value="">{t('allBranchesScope')}</NativeSelectOption>
                            )}
                            {targetLocations.map((loc) => (
                              <NativeSelectOption key={loc.id} value={loc.id}>
                                {loc.code} - {loc.name}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>
                      </div>
                    )}
                    <div className="space-y-1">
                      <Label htmlFor="hr-target-template">{t('targetTemplateLabel')}</Label>
                      <div className={PHONE_SELECT}>
                        <NativeSelect
                          id="hr-target-template"
                          value={effectiveTemplateId}
                          onChange={(e) => setTargetTemplateId(e.target.value)}
                          className="w-full"
                          data-testid="hr-target-template-select"
                        >
                          {templates.map((tpl) => (
                            <NativeSelectOption key={tpl.id} value={tpl.id}>
                              {tpl.code} - {tpl.name}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    </div>
                    {departments.length > 0 && (
                      <div className="space-y-1">
                        <Label htmlFor="hr-target-dept">{t('targetDepartmentLabel')}</Label>
                        <div className={PHONE_SELECT}>
                          <NativeSelect
                            id="hr-target-dept"
                            value={targetDeptId}
                            onChange={(e) => setTargetDeptId(e.target.value)}
                            className="w-full"
                            data-testid="hr-target-dept-select"
                          >
                            <NativeSelectOption value="">{t('allDepartmentsScope')}</NativeSelectOption>
                            {departments.map((d) => (
                              <NativeSelectOption key={d.id} value={d.id}>
                                {d.name}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>
                      </div>
                    )}
                    <div className="space-y-1">
                      <Label htmlFor="hr-target-dow">{t('targetDayLabel')}</Label>
                      <div className={PHONE_SELECT}>
                        <NativeSelect
                          id="hr-target-dow"
                          value={targetDayOfWeek}
                          onChange={(e) => setTargetDayOfWeek(e.target.value)}
                          className="w-full"
                          data-testid="hr-target-dow-select"
                        >
                          <NativeSelectOption value="">{t('everyDayOption')}</NativeSelectOption>
                          {DAYS_OF_WEEK.map((dow) => (
                            <NativeSelectOption key={dow} value={String(dow)}>
                              {t(`days.${dayKeyForDow(dow)}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="hr-target-min">{t('minHeadcountLabel')}</Label>
                      <Input
                        id="hr-target-min"
                        type="number"
                        min={0}
                        max={500}
                        value={targetMinHeadcount}
                        onChange={(e) => setTargetMinHeadcount(e.target.value)}
                        required
                        className={PHONE_TARGET}
                        data-testid="hr-target-min-input"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="hr-target-headcount">{t('targetHeadcountLabel')}</Label>
                      <Input
                        id="hr-target-headcount"
                        type="number"
                        min={0}
                        max={500}
                        value={targetHeadcount}
                        onChange={(e) => setTargetHeadcount(e.target.value)}
                        required
                        className={PHONE_TARGET}
                        data-testid="hr-target-headcount-input"
                      />
                    </div>
                  </div>
                  {headcountInvalid && <ErrorText>{t('targetHeadcountError')}</ErrorText>}
                  {upsertTargetMut.error && <ErrorText>{errorMessage(upsertTargetMut.error)}</ErrorText>}
                  <Button
                    type="submit"
                    size="sm"
                    className={PHONE_TARGET}
                    loading={upsertTargetMut.isPending}
                    disabled={!effectiveTemplateId || headcountInvalid}
                    data-testid="hr-target-save-btn"
                  >
                    {t('saveTargetBtn')}
                  </Button>
                </form>
              )}

              {targetsQ.error && <ErrorText>{errorMessage(targetsQ.error)}</ErrorText>}
              {archiveTargetMut.error && <ErrorText>{errorMessage(archiveTargetMut.error)}</ErrorText>}

              {targets.length === 0 ? (
                <Empty title={t('emptyTargetsTitle')} hint={t('emptyTargetsHint')} />
              ) : (
                <div className="divide-y divide-border rounded-lg border border-border bg-card" data-testid="hr-staffing-target-list">
                  {targets.map((target) => (
                    <div
                      key={target.id}
                      className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm"
                      data-testid={`hr-staffing-target-row-${target.id}`}
                    >
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                          <span>{target.shiftCode}</span>
                          <span className="text-muted-foreground">· {target.shiftName}</span>
                          {target.workLocationCode ? (
                            <Badge variant="outline">
                              {target.workLocationCode}
                              {target.workLocationName ? ` - ${target.workLocationName}` : ''}
                            </Badge>
                          ) : (
                            <Badge variant="secondary">{t('allBranchesScope')}</Badge>
                          )}
                        </div>
                        <div className="text-xs text-muted-foreground tabular-nums">
                          {target.departmentName ?? t('allDepartmentsScope')} ·{' '}
                          {target.dayOfWeek === null ? t('everyDayOption') : t(`days.${dayKeyForDow(target.dayOfWeek)}`)} ·{' '}
                          {t('headcountSummary', {
                            min: String(target.minHeadcount),
                            target: String(target.targetHeadcount),
                          })}
                        </div>
                      </div>
                      {(canManageOrgRoster ||
                        (target.workLocationId !== null &&
                          manageableLocationIds.includes(target.workLocationId))) && (
                        <div className="flex items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className={PHONE_TARGET}
                            onClick={() => openEditTarget(target)}
                            data-testid={`hr-staffing-target-edit-${target.id}`}
                          >
                            {t('editBtn')}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className={PHONE_TARGET}
                            loading={
                              archiveTargetMut.isPending &&
                              archiveTargetMut.variables?.targetId === target.id
                            }
                            disabled={archiveTargetMut.isPending}
                            onClick={() => archiveTargetMut.mutate({ targetId: target.id })}
                            data-testid={`hr-staffing-target-archive-${target.id}`}
                          >
                            {t('archiveBtn')}
                          </Button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </SheetBody>

        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => onOpenChange(false)}
            data-testid="hr-work-locations-drawer-close"
          >
            {tCommon('close')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
