// SPDX-License-Identifier: AGPL-3.0-only
// Optional pre-tagging context pickers (Project, Customer, Deal) for /meetings/record and the upload panel (#8913).
// Loads readable options under caller RLS, hides disabled modules cleanly via installedModules() and isModuleOff(),
// preserves URL-prefilled UUIDs even before lists resolve, and works 100% with AI off.
import { useQuery } from '@tanstack/react-query';
import { useMemo, type Dispatch, type SetStateAction } from 'react';
import { useTranslations } from 'use-intl';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { orpc } from '../lib/api.ts';
import { isModuleOff } from '../lib/errors.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MeetingContextValue {
  projectId: string;
  partyId: string;
  dealId: string;
}

interface MeetingContextAvailability {
  projectsVisible: boolean;
  partiesVisible: boolean;
  dealsVisible: boolean;
}

interface MeetingContextOption {
  id: string;
  label: string;
}

interface MeetingContextData extends MeetingContextAvailability {
  projects: readonly MeetingContextOption[];
  parties: readonly MeetingContextOption[];
  deals: readonly MeetingContextOption[];
}

export function normalizePrefillId(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '' || !UUID_RE.test(trimmed)) return '';
  return trimmed.toLowerCase();
}

export function meetingContextPayload(
  value: MeetingContextValue,
  availability: MeetingContextAvailability,
): { projectId?: string; partyId?: string; dealId?: string } {
  const projectId = availability.projectsVisible ? value.projectId.trim() : '';
  const partyId = availability.partiesVisible ? value.partyId.trim() : '';
  const dealId = availability.dealsVisible ? value.dealId.trim() : '';
  return {
    ...(projectId !== '' ? { projectId } : {}),
    ...(partyId !== '' ? { partyId } : {}),
    ...(dealId !== '' ? { dealId } : {}),
  };
}

export function useMeetingContextData(value: MeetingContextValue, enabled = true): MeetingContextData {
  const t = useTranslations('meetings');
  const modulesVersion = useModulesVersion();
  const modules = useMemo(() => {
    void modulesVersion;
    try {
      return installedModules();
    } catch {
      return [];
    }
  }, [modulesVersion]);

  const hasProjects = enabled && modules.includes('projects');
  const hasCrm = enabled && modules.includes('crm');
  const validPartyFilter = UUID_RE.test(value.partyId) ? value.partyId : undefined;

  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold'], limit: 100 } }),
    ...READ_ONCE,
    enabled: hasProjects,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });

  const contactsQuery = useQuery({
    ...orpc.crm.contacts.list.queryOptions({ input: { limit: 100 } }),
    ...READ_ONCE,
    enabled: hasCrm,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });

  const dealsQuery = useQuery({
    ...orpc.crm.deals.list.queryOptions({
      input: { status: 'open', limit: 50, ...(validPartyFilter !== undefined ? { partyId: validPartyFilter } : {}) },
    }),
    ...READ_ONCE,
    enabled: hasCrm,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });

  const projectsVisible = hasProjects && !isModuleOff(projectsQuery.error);
  const partiesVisible = hasCrm && !isModuleOff(contactsQuery.error);
  const dealsVisible = hasCrm && !isModuleOff(dealsQuery.error);

  const rawProjects = Array.isArray(projectsQuery.data?.projects) ? projectsQuery.data.projects : [];
  const rawContacts = Array.isArray(contactsQuery.data?.items) ? contactsQuery.data.items : [];
  const rawDeals = Array.isArray(dealsQuery.data?.items) ? dealsQuery.data.items : [];

  const missingProject =
    projectsVisible &&
    UUID_RE.test(value.projectId) &&
    projectsQuery.isSuccess &&
    !rawProjects.some((p) => p.id.toLowerCase() === value.projectId.toLowerCase());

  const missingParty =
    partiesVisible &&
    UUID_RE.test(value.partyId) &&
    contactsQuery.isSuccess &&
    !rawContacts.some((p) => p.id.toLowerCase() === value.partyId.toLowerCase());

  const missingDeal =
    dealsVisible &&
    UUID_RE.test(value.dealId) &&
    dealsQuery.isSuccess &&
    !rawDeals.some((d) => d.id.toLowerCase() === value.dealId.toLowerCase());

  const prefilledProject = useQuery({
    ...orpc.projects.get.queryOptions({ input: { id: value.projectId } }),
    ...READ_ONCE,
    enabled: missingProject,
    retry: false,
  });

  const prefilledParty = useQuery({
    ...orpc.crm.contacts.get.queryOptions({ input: { partyId: value.partyId } }),
    ...READ_ONCE,
    enabled: missingParty,
    retry: false,
  });

  const prefilledDeal = useQuery({
    ...orpc.crm.deals.get.queryOptions({ input: { dealId: value.dealId } }),
    ...READ_ONCE,
    enabled: missingDeal,
    retry: false,
  });

  const fallbackLabel = t('record.context.selectedFallback');

  const projects = useMemo<MeetingContextOption[]>(() => {
    const out = rawProjects.map((p) => ({ id: p.id, label: p.name }));
    if (value.projectId !== '' && !out.some((p) => p.id.toLowerCase() === value.projectId.toLowerCase())) {
      const resolvedName = typeof prefilledProject.data?.name === 'string' && prefilledProject.data.name.trim() !== '' ? prefilledProject.data.name : fallbackLabel;
      out.unshift({ id: value.projectId, label: resolvedName });
    }
    return out;
  }, [rawProjects, value.projectId, prefilledProject.data?.name, fallbackLabel]);

  const parties = useMemo<MeetingContextOption[]>(() => {
    const out = rawContacts.map((c) => ({ id: c.id, label: c.name }));
    if (value.partyId !== '' && !out.some((p) => p.id.toLowerCase() === value.partyId.toLowerCase())) {
      const resolvedName = typeof prefilledParty.data?.name === 'string' && prefilledParty.data.name.trim() !== '' ? prefilledParty.data.name : fallbackLabel;
      out.unshift({ id: value.partyId, label: resolvedName });
    }
    return out;
  }, [rawContacts, value.partyId, prefilledParty.data?.name, fallbackLabel]);

  const deals = useMemo<MeetingContextOption[]>(() => {
    const out = rawDeals.map((d) => ({
      id: d.id,
      label: d.partyName ? `${d.title} (${d.partyName})` : d.title,
    }));
    if (value.dealId !== '' && !out.some((d) => d.id.toLowerCase() === value.dealId.toLowerCase())) {
      const resolvedTitle = typeof prefilledDeal.data?.title === 'string' && prefilledDeal.data.title.trim() !== '' ? prefilledDeal.data.title : null;
      const resolvedParty = typeof prefilledDeal.data?.partyName === 'string' && prefilledDeal.data.partyName.trim() !== '' ? prefilledDeal.data.partyName : null;
      const resolvedLabel = resolvedTitle ? (resolvedParty ? `${resolvedTitle} (${resolvedParty})` : resolvedTitle) : fallbackLabel;
      out.unshift({ id: value.dealId, label: resolvedLabel });
    }
    return out;
  }, [rawDeals, value.dealId, prefilledDeal.data?.title, prefilledDeal.data?.partyName, fallbackLabel]);

  return { projectsVisible, partiesVisible, dealsVisible, projects, parties, deals };
}

export function MeetingContextPickers({
  value,
  onChange,
  data,
  disabled = false,
  lockedHint = null,
  idPrefix,
  columns = 3,
}: {
  value: MeetingContextValue;
  onChange: Dispatch<SetStateAction<MeetingContextValue>>;
  data: MeetingContextData;
  disabled?: boolean;
  lockedHint?: string | null;
  idPrefix: string;
  columns?: 2 | 3;
}) {
  const t = useTranslations('meetings');
  const { projectsVisible, partiesVisible, dealsVisible, projects, parties, deals } = data;
  if (!projectsVisible && !partiesVisible && !dealsVisible) return null;

  const gridClass = columns === 2 ? 'grid min-w-0 gap-3 sm:grid-cols-2' : 'grid min-w-0 gap-3 sm:grid-cols-3';

  return (
    <section
      aria-labelledby={`${idPrefix}-heading`}
      className="min-w-0 space-y-3 rounded-lg border border-border bg-muted/20 p-4"
      data-testid={`${idPrefix}-section`}
    >
      <div className="space-y-0.5">
        <h2 id={`${idPrefix}-heading`} className="text-sm font-medium text-foreground">
          {t('record.context.title')}
        </h2>
        <p className="text-xs text-muted-foreground">{lockedHint ?? t('record.context.hint')}</p>
      </div>
      <div className={gridClass}>
        {projectsVisible && (
          <div className="min-w-0 space-y-1">
            <Label htmlFor={`${idPrefix}-project`} className={PHONE_TARGET}>
              {t('record.context.project')}
            </Label>
            <NativeSelect
              id={`${idPrefix}-project`}
              className="w-full min-w-0 max-md:min-h-11"
              value={value.projectId}
              disabled={disabled}
              onChange={(e) => {
                const next = e.target.value;
                onChange((prev) => ({ ...prev, projectId: next }));
              }}
              data-testid={`${idPrefix}-project`}
            >
              <NativeSelectOption value="">{t('record.context.projectNone')}</NativeSelectOption>
              {projects.map((p) => (
                <NativeSelectOption key={p.id} value={p.id}>
                  {p.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        {partiesVisible && (
          <div className="min-w-0 space-y-1">
            <Label htmlFor={`${idPrefix}-party`} className={PHONE_TARGET}>
              {t('record.context.party')}
            </Label>
            <NativeSelect
              id={`${idPrefix}-party`}
              className="w-full min-w-0 max-md:min-h-11"
              value={value.partyId}
              disabled={disabled}
              onChange={(e) => {
                const next = e.target.value;
                onChange((prev) => ({ ...prev, partyId: next }));
              }}
              data-testid={`${idPrefix}-party`}
            >
              <NativeSelectOption value="">{t('record.context.partyNone')}</NativeSelectOption>
              {parties.map((p) => (
                <NativeSelectOption key={p.id} value={p.id}>
                  {p.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        {dealsVisible && (
          <div className="min-w-0 space-y-1">
            <Label htmlFor={`${idPrefix}-deal`} className={PHONE_TARGET}>
              {t('record.context.deal')}
            </Label>
            <NativeSelect
              id={`${idPrefix}-deal`}
              className="w-full min-w-0 max-md:min-h-11"
              value={value.dealId}
              disabled={disabled}
              onChange={(e) => {
                const next = e.target.value;
                onChange((prev) => ({ ...prev, dealId: next }));
              }}
              data-testid={`${idPrefix}-deal`}
            >
              <NativeSelectOption value="">{t('record.context.dealNone')}</NativeSelectOption>
              {deals.map((d) => (
                <NativeSelectOption key={d.id} value={d.id}>
                  {d.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
      </div>
    </section>
  );
}
