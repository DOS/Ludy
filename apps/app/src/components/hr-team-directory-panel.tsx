// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7B (#5379) modular team workspace for /hr/employees and /hr/my:
// - Team Absence Calendar ("Who's Out") with Ly absence coverage summary (`hr.absence_coverage_summary`)
// - Visual Org Chart from ludy_hr.department + manager_user_id + active headcounts
// - RBAC-safe Internal Directory (no wages, CCCD, bank, tax ID, or DOB year)
// - Deterministic Birthdays (day/month only) & 1+ year Work Anniversaries
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useDeferredValue, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrAbsenceCoverageBrief,
  type HrAbsenceOverlap,
  type HrOrgChartDepartment,
  type HrTeamAbsenceItem,
  type HrTeamCelebrationItem,
  type HrTeamDirectoryMember,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { HrTeamGridSkeleton, QueueCardsSkeleton } from './hr/hr-skeletons.tsx';
import { HrTeamLeaveCalendarPanel } from './hr/HrTeamLeaveCalendarPanel.tsx';
import { Empty, ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

function addDaysLocalDate(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export type HrTeamTab = 'absences' | 'orgChart' | 'directory' | 'celebrations';

export const HR_TEAM_TABS: readonly HrTeamTab[] = ['absences', 'orgChart', 'directory', 'celebrations'];

export function nextHrTeamTab(current: HrTeamTab, key: string): HrTeamTab | null {
  const idx = HR_TEAM_TABS.indexOf(current);
  if (idx === -1) return null;
  if (key === 'ArrowRight') return HR_TEAM_TABS[(idx + 1) % HR_TEAM_TABS.length] ?? null;
  if (key === 'ArrowLeft') return HR_TEAM_TABS[(idx - 1 + HR_TEAM_TABS.length) % HR_TEAM_TABS.length] ?? null;
  if (key === 'Home') return HR_TEAM_TABS[0] ?? null;
  if (key === 'End') return HR_TEAM_TABS[HR_TEAM_TABS.length - 1] ?? null;
  return null;
}

export function HrTeammateOverlapAlert({
  overlaps,
  testId = 'hr-teammate-overlap-warning',
}: {
  overlaps?: readonly HrAbsenceOverlap[] | undefined;
  testId?: string;
}) {
  const t = useTranslations('hrEmployees');
  if (!overlaps || overlaps.length === 0) return null;
  const names = overlaps.map((o) => `${o.employeeName} (${o.startOn} - ${o.endOn})`).join(', ');
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-foreground"
    >
      <Badge variant="warning">{t('overlapWarning', { count: String(overlaps.length) })}</Badge>
      <span className="text-muted-foreground">{t('overlapSummary', { names })}</span>
    </div>
  );
}

export function HrAbsenceCoverageCard({
  legalEntityId,
  departmentId,
  startOn,
  endOn,
  lang,
}: {
  legalEntityId?: string;
  departmentId?: string;
  startOn?: string;
  endOn?: string;
  lang: 'vi' | 'en';
}) {
  const t = useTranslations('hrTeam.absences');
  const f = useFormat();
  const [brief, setBrief] = useState<HrAbsenceCoverageBrief | null>(null);

  const runCoverage = useMutation({
    mutationFn: () =>
      client.hr.team.absenceCoverage({
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(departmentId ? { departmentId } : {}),
        ...(startOn ? { startOn } : {}),
        ...(endOn ? { endOn } : {}),
        lang,
      }),
    onSuccess: (data) => setBrief(data),
  });

  return (
    <div
      className="space-y-2 rounded-md bg-muted/30 p-3"
      data-testid="hr-absence-coverage-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">{t('coverageTitle')}</h3>
            <Badge variant="secondary">{t('coverageBadge')}</Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('coverageHint')}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_TARGET}
          loading={runCoverage.isPending}
          onClick={() => runCoverage.mutate()}
          data-testid="hr-absence-coverage-btn"
        >
          {runCoverage.isPending ? t('coverageRefreshing') : t('coverageRun')}
        </Button>
      </div>
      {runCoverage.error && <ErrorText>{errorMessage(runCoverage.error)}</ErrorText>}
      {brief && (
        <div className="space-y-2 border-t border-border pt-2 text-sm" data-testid="hr-absence-coverage-result">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-medium text-foreground">{brief.summary}</p>
            {!brief.ai.ok && (
              <Badge variant="outline" data-testid="hr-absence-coverage-fallback">
                {t('coverageFallback')}
              </Badge>
            )}
          </div>
          {brief.highlights.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              {brief.highlights.map((h, idx) => (
                <li key={`${idx}:${h}`}>{h}</li>
              ))}
            </ul>
          )}
          {brief.carryoverSummary && brief.carryoverSummary.totalEntries > 0 && (
            <p className="text-xs text-muted-foreground" data-testid="hr-absence-coverage-carryover">
              {t('carryoverLiability', {
                year: String(brief.carryoverSummary.toYear),
                remaining: brief.carryoverSummary.totalRemainingCarriedDays,
                carried: brief.carryoverSummary.totalCarriedDays,
                expiring: String(brief.carryoverSummary.expiringSoonEntries),
                payoutDays: brief.carryoverSummary.totalPayoutDays,
                payoutAmount: f.money(brief.carryoverSummary.totalPayoutAmount),
              })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export function HrTeamDirectoryWorkspace({
  mode,
  entities = [],
  canViewCoverage = mode === 'manager',
  initialTab = 'absences',
}: {
  mode: 'manager' | 'self';
  entities?: readonly LegalEntity[];
  canViewCoverage?: boolean;
  initialTab?: HrTeamTab;
}) {
  const t = useTranslations('hrTeam');
  const f = useFormat();
  const lang: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const today = vietnamToday();
  const defaultEnd = addDaysLocalDate(today, 14);

  const [tab, setTab] = useState<HrTeamTab>(initialTab);
  const [legalEntityId, setLegalEntityId] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [search, setSearch] = useState('');
  const [startOn, setStartOn] = useState(today);
  const [endOn, setEndOn] = useState(defaultEnd);
  const deferredSearch = useDeferredValue(search);
  const deferredStartOn = useDeferredValue(startOn);
  const deferredEndOn = useDeferredValue(endOn);
  const [windowDays, setWindowDays] = useState<number>(30);

  const entityFilter = legalEntityId || undefined;
  const deptFilter = departmentId || undefined;

  const orgChartQ = useQuery({
    ...orpc.hr.team.orgChart.queryOptions({
      input: entityFilter ? { legalEntityId: entityFilter } : {},
    }),
    ...ONCE,
  });

  const absencesQ = useQuery({
    ...orpc.hr.team.absences.queryOptions({
      input: {
        startOn: deferredStartOn,
        endOn: deferredEndOn >= deferredStartOn ? deferredEndOn : deferredStartOn,
        ...(entityFilter ? { legalEntityId: entityFilter } : {}),
        ...(deptFilter ? { departmentId: deptFilter } : {}),
      },
    }),
    enabled: tab === 'absences',
    ...ONCE,
  });

  const directoryQ = useQuery({
    ...orpc.hr.team.directory.queryOptions({
      input: {
        ...(entityFilter ? { legalEntityId: entityFilter } : {}),
        ...(deptFilter ? { departmentId: deptFilter } : {}),
        ...(deferredSearch.trim() ? { search: deferredSearch.trim() } : {}),
      },
    }),
    enabled: tab === 'directory',
    ...ONCE,
  });

  const celebrationsQ = useQuery({
    ...orpc.hr.team.celebrations.queryOptions({
      input: { windowDays },
    }),
    enabled: tab === 'celebrations',
    ...ONCE,
  });

  const deptOptions: readonly HrOrgChartDepartment[] = orgChartQ.data?.departments ?? [];
  const absences: readonly HrTeamAbsenceItem[] = absencesQ.data?.items ?? [];
  const directoryItems: readonly HrTeamDirectoryMember[] = directoryQ.data?.items ?? [];
  const celebrations: readonly HrTeamCelebrationItem[] = celebrationsQ.data?.items ?? [];

  const tabs = useMemo<ReadonlyArray<{ id: HrTeamTab; label: string }>>(() => {
    const labels: Record<HrTeamTab, string> = {
      absences: t('tabs.absences'),
      orgChart: t('tabs.orgChart'),
      directory: t('tabs.directory'),
      celebrations: t('tabs.celebrations'),
    };
    return HR_TEAM_TABS.map((id) => ({ id, label: labels[id] }));
  }, [t]);

  const tabId = (id: HrTeamTab) => `hr-team-tab-${mode}-${id}`;
  const panelId = (id: HrTeamTab) => `hr-team-tabpanel-${mode}-${id}`;

  return (
    <Card className="mt-6 block space-y-4 p-4" data-testid="hr-team-workspace">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        {entities.length > 1 && tab !== 'celebrations' && (
          <div className="flex items-center gap-2">
            <Label htmlFor={`hr-team-entity-${mode}`} className="text-xs text-muted-foreground">
              {t('filters.legalEntity')}
            </Label>
            <NativeSelect
              id={`hr-team-entity-${mode}`}
              className={PHONE_SELECT_TARGET}
              value={legalEntityId}
              onChange={(ev) => {
                const nextEntity = ev.target.value;
                startTransition(() => {
                  setLegalEntityId(nextEntity);
                  setDepartmentId('');
                });
              }}
              data-testid="hr-team-entity-filter"
            >
              <NativeSelectOption value="">{t('filters.allEntities')}</NativeSelectOption>
              {entities.map((e) => (
                <NativeSelectOption key={e.id} value={e.id}>
                  {e.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
      </div>

      <Tabs
        value={tab}
        onValueChange={(next) => startTransition(() => setTab(next as HrTeamTab))}
        className="space-y-4"
      >
        <TabsList
          variant="line"
          activateOnFocus
          aria-label={t('title')}
          className="w-full justify-start overflow-x-auto border-b border-border pb-1.5"
        >
          {tabs.map((item) => {
            const active = tab === item.id;
            return (
              <TabsTrigger
                key={item.id}
                value={item.id}
                id={tabId(item.id)}
                aria-controls={active ? panelId(item.id) : undefined}
                tabIndex={active ? 0 : -1}
                data-testid={`hr-team-tab-${item.id}`}
                className="max-md:min-h-11 flex-none px-3"
              >
                {item.label}
              </TabsTrigger>
            );
          })}
        </TabsList>

        <TabsContent
          value="absences"
          id={panelId('absences')}
          aria-labelledby={tabId('absences')}
          className="space-y-4"
          data-testid="hr-team-panel-absences"
        >
          {tab === 'absences' && (
            <>
              <HrTeamLeaveCalendarPanel
                id={`hr-team-leave-calendar-${mode}`}
                legalEntityId={entityFilter}
                departmentId={deptFilter}
                canRequestLeave={mode === 'self'}
              />

              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1">
                  <Label htmlFor={`hr-absence-start-${mode}`}>{t('filters.startOn')}</Label>
                  <Input
                    id={`hr-absence-start-${mode}`}
                    type="date"
                    value={startOn}
                    onChange={(ev) => {
                      const next = ev.target.value || today;
                      setStartOn(next);
                      if (endOn < next) setEndOn(next);
                    }}
                    className={PHONE_TARGET}
                    data-testid="hr-team-absence-start"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`hr-absence-end-${mode}`}>{t('filters.endOn')}</Label>
                  <Input
                    id={`hr-absence-end-${mode}`}
                    type="date"
                    min={startOn}
                    value={endOn}
                    onChange={(ev) => {
                      setEndOn(ev.target.value || startOn);
                    }}
                    className={PHONE_TARGET}
                    data-testid="hr-team-absence-end"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`hr-absence-dept-${mode}`}>{t('filters.department')}</Label>
                  <NativeSelect
                    id={`hr-absence-dept-${mode}`}
                    value={departmentId}
                    onChange={(ev) => {
                      const nextDept = ev.target.value;
                      startTransition(() => setDepartmentId(nextDept));
                    }}
                    className={PHONE_SELECT_TARGET}
                    data-testid="hr-team-absence-dept"
                  >
                    <NativeSelectOption value="">{t('filters.allDepartments')}</NativeSelectOption>
                    {deptOptions.map((d) => (
                      <NativeSelectOption key={d.id} value={d.id}>
                        {d.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>

              {canViewCoverage && (
                <HrAbsenceCoverageCard
                  {...(entityFilter ? { legalEntityId: entityFilter } : {})}
                  {...(deptFilter ? { departmentId: deptFilter } : {})}
                  startOn={deferredStartOn}
                  endOn={deferredEndOn >= deferredStartOn ? deferredEndOn : deferredStartOn}
                  lang={lang}
                />
              )}

              {absencesQ.isPending ? (
                <QueueCardsSkeleton rows={3} showActions={false} testId="hr-team-absences-skeleton" />
              ) : absencesQ.error ? (
                <ErrorText>{errorMessage(absencesQ.error)}</ErrorText>
              ) : absences.length === 0 ? (
                <Empty title={t('absences.empty')} />
              ) : (
                <ul className="divide-y divide-border rounded-md bg-muted/30" data-testid="hr-team-absence-list">
                  {absences.map((a) => (
                    <li
                      key={`${a.source}:${a.requestId}`}
                      data-testid="hr-team-absence-item"
                      className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{a.employeeName}</span>
                        <Badge variant="outline">{a.departmentName ?? t('absences.unassignedDept')}</Badge>
                        <Badge variant={a.source === 'trip' ? 'secondary' : 'outline'}>
                          {t(`absences.sources.${a.source}`)}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                        <span>
                          {f.date(a.startOn)} - {f.date(a.endOn)}
                        </span>
                        <Badge variant="secondary">{t('absences.daysCount', { days: a.days })}</Badge>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </TabsContent>

        <TabsContent
          value="orgChart"
          id={panelId('orgChart')}
          aria-labelledby={tabId('orgChart')}
          tabIndex={tab === 'orgChart' ? 0 : -1}
          className="space-y-4 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="hr-team-panel-org-chart"
        >
          {tab === 'orgChart' && (
            orgChartQ.isPending ? (
              <HrTeamGridSkeleton cards={3} testId="hr-team-org-chart-skeleton" />
            ) : orgChartQ.error ? (
              <ErrorText>{errorMessage(orgChartQ.error)}</ErrorText>
            ) : (orgChartQ.data?.totalActive ?? 0) === 0 && deptOptions.length === 0 ? (
              <Empty title={t('orgChart.empty')} />
            ) : (
              <div className="space-y-4">
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/5 p-3"
                  data-testid="hr-org-chart-root"
                >
                  <h3 className="text-sm font-semibold text-foreground">
                    {t('orgChart.rootTitle', { count: String(orgChartQ.data?.totalActive ?? 0) })}
                  </h3>
                </div>

                <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3" data-testid="hr-org-chart-grid">
                  {deptOptions.map((dept) => (
                    <div
                      key={dept.id}
                      data-testid="hr-org-chart-dept-card"
                      className="space-y-2 rounded-md bg-muted/30 p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <h4 className="font-medium text-foreground">
                            {dept.name}
                            {dept.code ? <span className="ml-1.5 text-xs text-muted-foreground">({dept.code})</span> : null}
                          </h4>
                          <p className="text-xs text-muted-foreground">
                            {dept.managerName
                              ? t('orgChart.managerPrefix', { name: dept.managerName })
                              : t('orgChart.noManager')}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline">{t(`orgChart.payFunctions.${dept.payFunction}`)}</Badge>
                          <Badge variant="secondary">{t('orgChart.headcount', { count: String(dept.activeEmployees) })}</Badge>
                        </div>
                      </div>
                      {dept.members.length > 0 && (
                        <ul className="space-y-1 border-t border-border pt-2 text-xs">
                          {dept.members.map((m) => (
                            <li key={m.id} className="flex items-center justify-between gap-2">
                              <span className="font-medium text-foreground">{m.displayName}</span>
                              <span className="text-muted-foreground">{m.jobTitle ?? '-'}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}

                  {(orgChartQ.data?.unassignedCount ?? 0) > 0 && (
                    <div
                      data-testid="hr-org-chart-unassigned-card"
                      className="space-y-2 rounded-md bg-muted/20 p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="font-medium text-foreground">{t('orgChart.unassignedTitle')}</h4>
                        <Badge variant="secondary">
                          {t('orgChart.headcount', { count: String(orgChartQ.data?.unassignedCount ?? 0) })}
                        </Badge>
                      </div>
                      <ul className="space-y-1 border-t border-border pt-2 text-xs">
                        {(orgChartQ.data?.unassignedMembers ?? []).map((m) => (
                          <li key={m.id} className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground">{m.displayName}</span>
                            <span className="text-muted-foreground">{m.jobTitle ?? '-'}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </div>
            )
          )}
        </TabsContent>

        <TabsContent
          value="directory"
          id={panelId('directory')}
          aria-labelledby={tabId('directory')}
          className="space-y-4"
          data-testid="hr-team-panel-directory"
        >
          {tab === 'directory' && (
            <>
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div className="flex flex-wrap items-end gap-3">
                  <div className="space-y-1">
                    <Label htmlFor={`hr-dir-search-${mode}`}>{t('filters.search')}</Label>
                    <Input
                      id={`hr-dir-search-${mode}`}
                      type="search"
                      value={search}
                      placeholder={t('filters.searchPlaceholder')}
                      onChange={(ev) => setSearch(ev.target.value)}
                      className={`min-w-64 ${PHONE_TARGET}`}
                      data-testid="hr-team-directory-search"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`hr-dir-dept-${mode}`}>{t('filters.department')}</Label>
                    <NativeSelect
                      id={`hr-dir-dept-${mode}`}
                      value={departmentId}
                      onChange={(ev) => {
                        const nextDept = ev.target.value;
                        startTransition(() => setDepartmentId(nextDept));
                      }}
                      className={PHONE_SELECT_TARGET}
                      data-testid="hr-team-directory-dept"
                    >
                      <NativeSelectOption value="">{t('filters.allDepartments')}</NativeSelectOption>
                      {deptOptions.map((d) => (
                        <NativeSelectOption key={d.id} value={d.id}>
                          {d.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                </div>
                {directoryQ.data && (
                  <span className="text-xs text-muted-foreground" data-testid="hr-team-directory-count">
                    {t('directory.totalCount', { shown: String(directoryItems.length), total: String(directoryQ.data.totalActive) })}
                  </span>
                )}
              </div>

              <p className="text-xs text-muted-foreground">{t('directory.privacyNote')}</p>

              {directoryQ.isPending ? (
                <HrTeamGridSkeleton cards={6} testId="hr-team-directory-skeleton" />
              ) : directoryQ.error ? (
                <ErrorText>{errorMessage(directoryQ.error)}</ErrorText>
              ) : directoryItems.length === 0 ? (
                <Empty title={t('directory.empty')} />
              ) : (
                <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3" data-testid="hr-team-directory-grid">
                  {directoryItems.map((m) => (
                    <div
                      key={m.id}
                      data-testid="hr-team-directory-card"
                      className="space-y-1.5 rounded-md bg-muted/30 p-3 text-sm"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-foreground">{m.displayName}</span>
                        {m.isManager && <Badge variant="secondary">{t('directory.managerBadge')}</Badge>}
                      </div>
                      <p className="text-xs text-muted-foreground">{m.jobTitle ?? t('directory.noTitle')}</p>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {m.departmentName && <Badge variant="outline">{m.departmentName}</Badge>}
                        <Badge variant="outline">{t(`directory.tenure.${m.tenureBucket}`)}</Badge>
                      </div>
                      <div className="space-y-0.5 pt-1 text-xs text-muted-foreground">
                        <p>{m.workEmail ?? t('directory.noEmail')}</p>
                        {m.startedOn && <p className="tabular-nums">{t('directory.startedPrefix', { date: f.date(m.startedOn) })}</p>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </TabsContent>

        <TabsContent
          value="celebrations"
          id={panelId('celebrations')}
          aria-labelledby={tabId('celebrations')}
          className="space-y-4"
          data-testid="hr-team-panel-celebrations"
        >
          {tab === 'celebrations' && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-muted-foreground">{t('celebrations.privacyNote')}</p>
                <div className="flex items-center gap-2">
                  <Label htmlFor={`hr-cel-window-${mode}`} className="text-xs text-muted-foreground">
                    {t('filters.windowDays')}
                  </Label>
                  <NativeSelect
                    id={`hr-cel-window-${mode}`}
                    value={String(windowDays)}
                    onChange={(ev) => {
                      const nextDays = Number(ev.target.value) || 30;
                      startTransition(() => setWindowDays(nextDays));
                    }}
                    className={PHONE_SELECT_TARGET}
                    data-testid="hr-team-celebrations-window"
                  >
                    <NativeSelectOption value="7">7</NativeSelectOption>
                    <NativeSelectOption value="14">14</NativeSelectOption>
                    <NativeSelectOption value="30">30</NativeSelectOption>
                    <NativeSelectOption value="60">60</NativeSelectOption>
                  </NativeSelect>
                </div>
              </div>

              {celebrationsQ.isPending ? (
                <QueueCardsSkeleton rows={3} showActions={false} testId="hr-team-celebrations-skeleton" />
              ) : celebrationsQ.error ? (
                <ErrorText>{errorMessage(celebrationsQ.error)}</ErrorText>
              ) : celebrations.length === 0 ? (
                <Empty title={t('celebrations.empty', { days: String(windowDays) })} />
              ) : (
                <ul className="divide-y divide-border rounded-md bg-muted/30" data-testid="hr-team-celebrations-list">
                  {celebrations.map((c) => (
                    <li
                      key={`${c.kind}:${c.employeeId}:${c.occurrenceDate}`}
                      data-testid="hr-team-celebration-item"
                      className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{c.displayName}</span>
                        {c.departmentName && <Badge variant="outline">{c.departmentName}</Badge>}
                        <Badge variant={c.kind === 'anniversary' ? 'secondary' : 'outline'}>
                          {c.kind === 'anniversary'
                            ? t('celebrations.anniversaryLabel', { years: String(c.yearsOfService ?? 1) })
                            : t('celebrations.birthdayLabel')}
                        </Badge>
                      </div>
                      <span className="text-xs font-medium text-muted-foreground tabular-nums">
                        {t('celebrations.dayMonthPrefix', { date: c.dayMonth })}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </TabsContent>
      </Tabs>
    </Card>
  );
}
