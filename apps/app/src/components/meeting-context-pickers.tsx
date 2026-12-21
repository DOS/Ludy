// SPDX-License-Identifier: AGPL-3.0-only
// Optional pre-tagging context pickers (Project, Customer, Deal) for /meetings/record and the upload panel (#8913).
// Loads readable options under caller RLS, hides disabled modules cleanly via installedModules() and isModuleOff(),
// preserves URL-prefilled UUIDs even before lists resolve, and works 100% with AI off.
// Hardened in #10967: canonical lowercase UUIDs, party/deal reconciliation, sanitized labels, visible load errors,
// and useId()-scoped DOM ids.
import { useQuery } from '@tanstack/react-query';
import { useId, useMemo, type Dispatch, type SetStateAction } from 'react';
import { useTranslations } from 'use-intl';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { orpc } from '../lib/api.ts';
import { isModuleOff } from '../lib/errors.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Format characters (zero-width, BOM, bidi controls), control characters and whitespace never belong in a UUID.
const ID_NOISE_RE = /[\p{Cf}\p{Cc}\s]/gu;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const LABEL_FORMAT_RE = /\p{Cf}/gu;
const LABEL_CONTROL_RE = /[\p{Cc}\u2028\u2029]+/gu;
const LABEL_MAX_CHARS = 160;
const EMPTY: readonly never[] = [];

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

export interface MeetingContextOption {
  id: string;
  label: string;
  /** The deal's customer, when known; used to clear a deal that no longer fits the chosen customer. */
  partyId?: string;
}

interface MeetingContextData extends MeetingContextAvailability {
  projects: readonly MeetingContextOption[];
  parties: readonly MeetingContextOption[];
  deals: readonly MeetingContextOption[];
  projectsFailed?: boolean;
  partiesFailed?: boolean;
  dealsFailed?: boolean;
}

/** Canonical form of a UUID from a URL, an option or state: invisible characters stripped, validated, lowercase. */
export function normalizePrefillId(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const scrubbed = raw.replace(ID_NOISE_RE, '');
  if (scrubbed === '' || !UUID_RE.test(scrubbed)) return '';
  return scrubbed.toLowerCase();
}

/**
 * A label safe to show in an option: lone surrogates and format characters (bidi overrides, zero-width) removed,
 * control characters and line breaks folded to a space, whitespace collapsed, NFC-normalized and bounded.
 * Returns '' when nothing visible is left.
 */
export function sanitizeContextLabel(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(LABEL_FORMAT_RE, '')
    .replace(LABEL_CONTROL_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .normalize('NFC');
  const chars = Array.from(cleaned);
  return chars.length > LABEL_MAX_CHARS ? `${chars.slice(0, LABEL_MAX_CHARS - 1).join('').trimEnd()}…` : cleaned;
}

export function meetingContextPayload(
  value: MeetingContextValue,
  availability: MeetingContextAvailability,
): { projectId?: string; partyId?: string; dealId?: string } {
  const projectId = availability.projectsVisible ? normalizePrefillId(value.projectId) : '';
  const partyId = availability.partiesVisible ? normalizePrefillId(value.partyId) : '';
  const dealId = availability.dealsVisible ? normalizePrefillId(value.dealId) : '';
  return {
    ...(projectId !== '' ? { projectId } : {}),
    ...(partyId !== '' ? { partyId } : {}),
    ...(dealId !== '' ? { dealId } : {}),
  };
}

/**
 * The next context after the customer changes: a selected deal known to belong to another customer is cleared.
 * A deal whose customer is unknown, or a cleared customer, keeps the deal.
 */
export function reconcilePartyChange(
  prev: MeetingContextValue,
  nextPartyRaw: string,
  deals: readonly MeetingContextOption[],
): MeetingContextValue {
  const partyId = normalizePrefillId(nextPartyRaw);
  const dealId = normalizePrefillId(prev.dealId);
  if (partyId === '' || dealId === '') return { ...prev, partyId, dealId };
  const deal = deals.find((d) => d.id === dealId);
  const dealParty = normalizePrefillId(deal?.partyId);
  return { ...prev, partyId, dealId: dealParty !== '' && dealParty !== partyId ? '' : dealId };
}

/** Builds options with lowercase ids, sanitized labels and no duplicate (case-variant) ids, keeping the first. */
function buildOptions<T>(
  rows: readonly T[],
  toOption: (row: T) => { id: unknown; label: string; partyId?: unknown },
  fallbackLabel: string,
): MeetingContextOption[] {
  const seen = new Set<string>();
  const out: MeetingContextOption[] = [];
  for (const row of rows) {
    const raw = toOption(row);
    const id = normalizePrefillId(typeof raw.id === 'string' ? raw.id : '');
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    const partyId = normalizePrefillId(typeof raw.partyId === 'string' ? raw.partyId : '');
    out.push({ id, label: raw.label !== '' ? raw.label : fallbackLabel, ...(partyId !== '' ? { partyId } : {}) });
  }
  return out;
}

function dealLabel(title: unknown, partyName: unknown): string {
  const cleanTitle = sanitizeContextLabel(title);
  const cleanParty = sanitizeContextLabel(partyName);
  if (cleanTitle === '') return '';
  return cleanParty !== '' ? `${cleanTitle} (${cleanParty})` : cleanTitle;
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

  const projectId = normalizePrefillId(value.projectId);
  const partyId = normalizePrefillId(value.partyId);
  const dealId = normalizePrefillId(value.dealId);

  const hasProjects = enabled && modules.includes('projects');
  const hasCrm = enabled && modules.includes('crm');
  const validPartyFilter = partyId !== '' ? partyId : undefined;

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

  const projectsListVisible = hasProjects && !isModuleOff(projectsQuery.error);
  const partiesListVisible = hasCrm && !isModuleOff(contactsQuery.error);
  const dealsListVisible = hasCrm && !isModuleOff(dealsQuery.error);

  const rawProjects = Array.isArray(projectsQuery.data?.projects) ? projectsQuery.data.projects : EMPTY;
  const rawContacts = Array.isArray(contactsQuery.data?.items) ? contactsQuery.data.items : EMPTY;
  const rawDeals = Array.isArray(dealsQuery.data?.items) ? dealsQuery.data.items : EMPTY;

  const fallbackLabel = t('record.context.selectedFallback');

  const listedProjects = useMemo(
    () => buildOptions(rawProjects, (p) => ({ id: p.id, label: sanitizeContextLabel(p.name) }), fallbackLabel),
    [rawProjects, fallbackLabel],
  );
  const listedParties = useMemo(
    () => buildOptions(rawContacts, (c) => ({ id: c.id, label: sanitizeContextLabel(c.name) }), fallbackLabel),
    [rawContacts, fallbackLabel],
  );
  const listedDeals = useMemo(
    () => buildOptions(rawDeals, (d) => ({ id: d.id, label: dealLabel(d.title, d.partyName), partyId: d.partyId }), fallbackLabel),
    [rawDeals, fallbackLabel],
  );

  const missingProject = projectsListVisible && projectId !== '' && projectsQuery.isSuccess && !listedProjects.some((p) => p.id === projectId);
  const missingParty = partiesListVisible && partyId !== '' && contactsQuery.isSuccess && !listedParties.some((p) => p.id === partyId);
  const missingDeal = dealsListVisible && dealId !== '' && dealsQuery.isSuccess && !listedDeals.some((d) => d.id === dealId);

  const prefilledProject = useQuery({
    ...orpc.projects.get.queryOptions({ input: { id: projectId } }),
    ...READ_ONCE,
    enabled: missingProject,
    retry: false,
  });

  const prefilledParty = useQuery({
    ...orpc.crm.contacts.get.queryOptions({ input: { partyId } }),
    ...READ_ONCE,
    enabled: missingParty,
    retry: false,
  });

  const prefilledDeal = useQuery({
    ...orpc.crm.deals.get.queryOptions({ input: { dealId } }),
    ...READ_ONCE,
    enabled: missingDeal,
    retry: false,
  });

  // MODULE_OFF from a prefilled single-item lookup hides the picker just like one from its list.
  const projectsVisible = projectsListVisible && !isModuleOff(prefilledProject.error);
  const partiesVisible = partiesListVisible && !isModuleOff(prefilledParty.error);
  const dealsVisible = dealsListVisible && !isModuleOff(prefilledDeal.error);

  const prefilledProjectName = sanitizeContextLabel(prefilledProject.data?.name);
  const prefilledPartyName = sanitizeContextLabel(prefilledParty.data?.name);
  const prefilledDealLabel = dealLabel(prefilledDeal.data?.title, prefilledDeal.data?.partyName);
  const prefilledDealParty = normalizePrefillId(typeof prefilledDeal.data?.partyId === 'string' ? prefilledDeal.data.partyId : '');

  const projects = useMemo<MeetingContextOption[]>(() => {
    if (projectId === '' || listedProjects.some((p) => p.id === projectId)) return listedProjects;
    return [{ id: projectId, label: prefilledProjectName !== '' ? prefilledProjectName : fallbackLabel }, ...listedProjects];
  }, [listedProjects, projectId, prefilledProjectName, fallbackLabel]);

  const parties = useMemo<MeetingContextOption[]>(() => {
    if (partyId === '' || listedParties.some((p) => p.id === partyId)) return listedParties;
    return [{ id: partyId, label: prefilledPartyName !== '' ? prefilledPartyName : fallbackLabel }, ...listedParties];
  }, [listedParties, partyId, prefilledPartyName, fallbackLabel]);

  const deals = useMemo<MeetingContextOption[]>(() => {
    if (dealId === '' || listedDeals.some((d) => d.id === dealId)) return listedDeals;
    return [
      {
        id: dealId,
        label: prefilledDealLabel !== '' ? prefilledDealLabel : fallbackLabel,
        ...(prefilledDealParty !== '' ? { partyId: prefilledDealParty } : {}),
      },
      ...listedDeals,
    ];
  }, [listedDeals, dealId, prefilledDealLabel, prefilledDealParty, fallbackLabel]);

  return {
    projectsVisible,
    partiesVisible,
    dealsVisible,
    projects,
    parties,
    deals,
    projectsFailed: projectsVisible && projectsQuery.isError,
    partiesFailed: partiesVisible && contactsQuery.isError,
    dealsFailed: dealsVisible && dealsQuery.isError,
  };
}

function scopedIdBase(idPrefix: string, reactId: string): string {
  const prefix = idPrefix.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'meeting-context';
  return `${prefix}-${reactId.replace(/[^A-Za-z0-9_-]/g, '')}`;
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
  const reactId = useId();
  const { projectsVisible, partiesVisible, dealsVisible, projects, parties, deals } = data;
  if (!projectsVisible && !partiesVisible && !dealsVisible) return null;

  const base = scopedIdBase(idPrefix, reactId);
  const testPrefix = idPrefix.replace(/\s+/g, '');
  const ids = {
    heading: `${base}-heading`,
    hint: `${base}-hint`,
    project: `${base}-project`,
    party: `${base}-party`,
    deal: `${base}-deal`,
  };
  const describedBy = (field: 'project' | 'party' | 'deal', failed: boolean | undefined) =>
    failed ? `${ids.hint} ${base}-${field}-error` : ids.hint;
  const gridClass = columns === 2 ? 'grid min-w-0 gap-3 sm:grid-cols-2' : 'grid min-w-0 gap-3 sm:grid-cols-3';
  const errorNotice = (field: 'project' | 'party' | 'deal', failed: boolean | undefined) =>
    failed ? (
      <p
        id={`${base}-${field}-error`}
        role="status"
        aria-live="polite"
        className="text-xs text-destructive"
        data-testid={`${testPrefix}-${field}-error`}
      >
        {t('record.context.loadFailed')}
      </p>
    ) : null;

  return (
    <section
      aria-labelledby={ids.heading}
      className="min-w-0 space-y-3 rounded-lg border border-border bg-muted/20 p-4"
      data-testid={`${testPrefix}-section`}
    >
      <div className="space-y-0.5">
        <h2 id={ids.heading} className="text-sm font-medium text-foreground">
          {t('record.context.title')}
        </h2>
        <p id={ids.hint} className="text-xs text-muted-foreground">
          {lockedHint ?? t('record.context.hint')}
        </p>
      </div>
      <div className={gridClass}>
        {projectsVisible && (
          <div className="min-w-0 space-y-1">
            <Label htmlFor={ids.project} className={PHONE_TARGET}>
              {t('record.context.project')}
            </Label>
            <NativeSelect
              id={ids.project}
              className="w-full min-w-0 max-md:min-h-11"
              value={normalizePrefillId(value.projectId)}
              disabled={disabled}
              aria-describedby={describedBy('project', data.projectsFailed)}
              onChange={(e) => {
                const next = normalizePrefillId(e.target.value);
                onChange((prev) => ({ ...prev, projectId: next }));
              }}
              data-testid={`${testPrefix}-project`}
            >
              <NativeSelectOption value="">{t('record.context.projectNone')}</NativeSelectOption>
              {projects.map((p) => (
                <NativeSelectOption key={p.id} value={p.id}>
                  {p.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {errorNotice('project', data.projectsFailed)}
          </div>
        )}
        {partiesVisible && (
          <div className="min-w-0 space-y-1">
            <Label htmlFor={ids.party} className={PHONE_TARGET}>
              {t('record.context.party')}
            </Label>
            <NativeSelect
              id={ids.party}
              className="w-full min-w-0 max-md:min-h-11"
              value={normalizePrefillId(value.partyId)}
              disabled={disabled}
              aria-describedby={describedBy('party', data.partiesFailed)}
              onChange={(e) => {
                const next = e.target.value;
                onChange((prev) => reconcilePartyChange(prev, next, deals));
              }}
              data-testid={`${testPrefix}-party`}
            >
              <NativeSelectOption value="">{t('record.context.partyNone')}</NativeSelectOption>
              {parties.map((p) => (
                <NativeSelectOption key={p.id} value={p.id}>
                  {p.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {errorNotice('party', data.partiesFailed)}
          </div>
        )}
        {dealsVisible && (
          <div className="min-w-0 space-y-1">
            <Label htmlFor={ids.deal} className={PHONE_TARGET}>
              {t('record.context.deal')}
            </Label>
            <NativeSelect
              id={ids.deal}
              className="w-full min-w-0 max-md:min-h-11"
              value={normalizePrefillId(value.dealId)}
              disabled={disabled}
              aria-describedby={describedBy('deal', data.dealsFailed)}
              onChange={(e) => {
                const next = normalizePrefillId(e.target.value);
                onChange((prev) => ({ ...prev, dealId: next }));
              }}
              data-testid={`${testPrefix}-deal`}
            >
              <NativeSelectOption value="">{t('record.context.dealNone')}</NativeSelectOption>
              {deals.map((d) => (
                <NativeSelectOption key={d.id} value={d.id}>
                  {d.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {errorNotice('deal', data.dealsFailed)}
          </div>
        )}
      </div>
    </section>
  );
}
