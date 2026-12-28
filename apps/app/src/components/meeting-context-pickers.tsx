// SPDX-License-Identifier: AGPL-3.0-only
// Optional pre-tagging context pickers (Project, Customer, Deal) for /meetings/record and the upload panel (#8913, #11691, #10967).
// Loads readable options under caller RLS with org+epoch query fencing, hides disabled modules cleanly via installedModules()
// and nested isModuleOffError() across list and prefill lookups, normalizes UUIDs (stripping invisible format/control marks)
// across payloads/queries/selects, reconciles incompatible deals when Customer changes, sanitizes display labels, surfaces
// non-MODULE_OFF failures with ref-locked retry recovery, links hint and error notices via aria-describedby, and works 100% with AI off.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { errorMessage, orpc } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { isModuleOff } from '../lib/errors.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Format characters (zero-width, BOM, BiDi controls) and control characters never belong in a UUID.
const ID_NOISE_RE = /[\p{Cf}\p{Cc}]/gu;
const MAX_ERROR_DEPTH = 6;
const MAX_ERROR_NODES = 32;
const ERROR_WRAPPER_KEYS = ['cause', 'data', 'error', 'response'] as const;
const UNSAFE_ID_PREFIX_RE = /[^A-Za-z0-9_-]+/g;

// Strips C0/C1 controls, BiDi overrides/isolates, zero-width/invisible format marks, Hangul/Braille fillers,
// and lone surrogates while preserving valid emoji ZWJ and subdivision flag sequences.
const DISPLAY_LINE_BREAKS_RE = /(?:\r\n|[\t\n\r\v\f\u0085\u2028\u2029])+/gu;
const DISPLAY_UNSAFE_RE =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,6}\u{E007F})|((?!\u200D)\p{Cf}|(?<!\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)\u200D|\u200D(?!\p{Extended_Pictographic})|\p{Cc}|\p{Cs}|\u034F|[\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\u{E0000}-\u{E007F}])/gu;
const DISPLAY_VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;
const DISPLAY_WHITESPACE_RUN_RE = /\s+/gu;

export interface MeetingContextValue {
  projectId: string;
  partyId: string;
  dealId: string;
}

export interface MeetingContextAvailability {
  projectsVisible: boolean;
  partiesVisible: boolean;
  dealsVisible: boolean;
}

export interface MeetingContextOption {
  id: string;
  label: string;
  /** The deal's customer, when known; used to clear an incompatible deal when the customer changes. */
  partyId?: string;
}

export interface MeetingContextData extends MeetingContextAvailability {
  projects: readonly MeetingContextOption[];
  parties: readonly MeetingContextOption[];
  deals: readonly MeetingContextOption[];
  loadError?: unknown;
  projectsError?: unknown;
  partiesError?: unknown;
  dealsError?: unknown;
  isRetrying?: boolean;
  scopeKey?: string;
  retry?: () => Promise<void>;
}

function readActiveOrgSlug(): string {
  try {
    const slug = getCurrentOrg();
    return typeof slug === 'string' ? slug.trim() : '';
  } catch {
    return '';
  }
}

function readFieldSafely(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** Detects direct or wrapped MODULE_OFF refusals across error, cause, and data chains with cycle and getter safety. */
export function isModuleOffError(error: unknown): boolean {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return false;
  const seen = new Set<object>();
  const queue: Array<{ node: object; depth: number }> = [{ node: error, depth: 0 }];
  for (let head = 0; head < queue.length && seen.size < MAX_ERROR_NODES; head += 1) {
    const current = queue[head]!;
    if (seen.has(current.node)) continue;
    seen.add(current.node);
    try {
      if (isModuleOff(current.node)) return true;
    } catch {
      // Fall through to getter-safe field checks below.
    }
    const code = readFieldSafely(current.node, 'code');
    if (typeof code === 'string' && code.trim() === 'MODULE_OFF') return true;
    if (current.depth >= MAX_ERROR_DEPTH) continue;
    for (const key of ERROR_WRAPPER_KEYS) {
      const child = readFieldSafely(current.node, key);
      if (child !== null && (typeof child === 'object' || typeof child === 'function') && !seen.has(child)) {
        queue.push({ node: child, depth: current.depth + 1 });
      }
    }
  }
  return false;
}

/** Sanitizes single-line picker text against controls, BiDi overrides, invisible fillers, lone surrogates, and selector-only strings. */
export function sanitizeContextText(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(DISPLAY_LINE_BREAKS_RE, ' ')
    .replace(DISPLAY_UNSAFE_RE, (_match, emojiTagSeq: string | undefined) => emojiTagSeq ?? '')
    .normalize('NFC')
    .replace(DISPLAY_WHITESPACE_RUN_RE, ' ')
    .trim();
  if (cleaned === '') return '';
  return cleaned.replace(DISPLAY_VARIATION_SELECTORS_RE, '').trim() === '' ? '' : cleaned;
}

/** Sanitizes an HTML idPrefix to safe identifier characters while preserving standard prefixes verbatim. */
export function sanitizeIdPrefix(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().replace(UNSAFE_ID_PREFIX_RE, '-').replace(/^-+|-+$/g, '');
  return cleaned !== '' ? cleaned : fallback;
}

export function normalizePrefillId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const scrubbed = raw.replace(ID_NOISE_RE, '').trim();
  if (scrubbed === '' || !UUID_RE.test(scrubbed)) return '';
  return scrubbed.toLowerCase();
}

export function meetingContextPayload(
  value: MeetingContextValue,
  availability: MeetingContextAvailability,
): { projectId?: string; partyId?: string; dealId?: string } {
  const projectId = availability.projectsVisible ? normalizePrefillId(value?.projectId) : '';
  const partyId = availability.partiesVisible ? normalizePrefillId(value?.partyId) : '';
  const dealId = availability.dealsVisible ? normalizePrefillId(value?.dealId) : '';
  return {
    ...(projectId !== '' ? { projectId } : {}),
    ...(partyId !== '' ? { partyId } : {}),
    ...(dealId !== '' ? { dealId } : {}),
  };
}

/**
 * Computes the next context after Customer changes: clears a selected deal known to belong to another customer.
 * Keeps the deal when the customer matches, the customer is cleared, or the deal's customer is unknown.
 */
export function reconcilePartyChange(
  prev: MeetingContextValue,
  nextPartyRaw: string,
  deals: readonly MeetingContextOption[],
): MeetingContextValue {
  const partyId = normalizePrefillId(nextPartyRaw);
  const dealId = normalizePrefillId(prev?.dealId);
  if (partyId === '' || dealId === '') return { ...prev, partyId, dealId };
  const deal = deals.find((d) => normalizePrefillId(d?.id) === dealId);
  const dealParty = normalizePrefillId(deal?.partyId);
  return { ...prev, partyId, dealId: dealParty !== '' && dealParty !== partyId ? '' : dealId };
}

function formatDealLabel(rawTitle: unknown, rawPartyName: unknown, fallbackLabel: string): string {
  const title = sanitizeContextText(rawTitle);
  if (title === '') return fallbackLabel;
  const partyName = sanitizeContextText(rawPartyName);
  return partyName !== '' ? `${title} (${partyName})` : title;
}

function normalizeOptions(
  rawOptions: readonly MeetingContextOption[] | undefined,
  fallbackLabel: string,
): MeetingContextOption[] {
  if (!Array.isArray(rawOptions)) return [];
  const out: MeetingContextOption[] = [];
  const seen = new Set<string>();
  for (const entry of rawOptions) {
    if (!entry || typeof entry !== 'object') continue;
    const id = normalizePrefillId((entry as { id?: unknown }).id);
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    const label = sanitizeContextText((entry as { label?: unknown }).label) || fallbackLabel;
    const partyId = normalizePrefillId((entry as { partyId?: unknown }).partyId);
    out.push(partyId !== '' ? { id, label, partyId } : { id, label });
  }
  return out;
}

function safeErrorText(err: unknown): string {
  try {
    const formatted = sanitizeContextText(errorMessage(err));
    return formatted !== '' ? formatted : sanitizeContextText(errorMessage(null));
  } catch {
    try {
      return sanitizeContextText(errorMessage(null));
    } catch {
      return '';
    }
  }
}

export function useMeetingContextData(value: MeetingContextValue, enabled = true): MeetingContextData {
  const t = useTranslations('meetings');
  const qc = useQueryClient();
  const activeOrg = readActiveOrgSlug();
  const cacheEpoch = getCacheEpoch(qc);
  const scopeKey = JSON.stringify([activeOrg, cacheEpoch]);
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
  const normalizedProjectId = normalizePrefillId(value?.projectId);
  const normalizedPartyId = normalizePrefillId(value?.partyId);
  const normalizedDealId = normalizePrefillId(value?.dealId);
  const validPartyFilter = normalizedPartyId !== '' ? normalizedPartyId : undefined;

  const projectsListBase = orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold'], limit: 100 } });
  const projectsQuery = useQuery({
    ...projectsListBase,
    queryKey: [...projectsListBase.queryKey, activeOrg, cacheEpoch],
    ...READ_ONCE,
    enabled: hasProjects,
    retry: (count, error) => !isModuleOffError(error) && count < 1,
  });

  const contactsListBase = orpc.crm.contacts.list.queryOptions({ input: { limit: 100 } });
  const contactsQuery = useQuery({
    ...contactsListBase,
    queryKey: [...contactsListBase.queryKey, activeOrg, cacheEpoch],
    ...READ_ONCE,
    enabled: hasCrm,
    retry: (count, error) => !isModuleOffError(error) && count < 1,
  });

  const dealsListBase = orpc.crm.deals.list.queryOptions({
    input: { status: 'open', limit: 50, ...(validPartyFilter !== undefined ? { partyId: validPartyFilter } : {}) },
  });
  const dealsQuery = useQuery({
    ...dealsListBase,
    queryKey: [...dealsListBase.queryKey, activeOrg, cacheEpoch],
    ...READ_ONCE,
    enabled: hasCrm,
    retry: (count, error) => !isModuleOffError(error) && count < 1,
  });

  const projectsListVisible = hasProjects && !isModuleOffError(projectsQuery.error);
  const partiesListVisible = hasCrm && !isModuleOffError(contactsQuery.error);
  const dealsListVisible = hasCrm && !isModuleOffError(dealsQuery.error);

  const rawFallback = sanitizeContextText(t('record.context.selectedFallback'));
  const fallbackLabel = rawFallback !== '' ? rawFallback : '...';

  const baseProjects = useMemo<MeetingContextOption[]>(() => {
    const rawProjects = Array.isArray(projectsQuery.data?.projects) ? projectsQuery.data.projects : [];
    const out: MeetingContextOption[] = [];
    const seen = new Set<string>();
    for (const entry of rawProjects) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as { id?: unknown; name?: unknown };
      const id = normalizePrefillId(rec.id);
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, label: sanitizeContextText(rec.name) || fallbackLabel });
    }
    return out;
  }, [projectsQuery.data?.projects, fallbackLabel]);

  const baseParties = useMemo<MeetingContextOption[]>(() => {
    const rawContacts = Array.isArray(contactsQuery.data?.items) ? contactsQuery.data.items : [];
    const out: MeetingContextOption[] = [];
    const seen = new Set<string>();
    for (const entry of rawContacts) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as { id?: unknown; name?: unknown };
      const id = normalizePrefillId(rec.id);
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, label: sanitizeContextText(rec.name) || fallbackLabel });
    }
    return out;
  }, [contactsQuery.data?.items, fallbackLabel]);

  const baseDeals = useMemo<MeetingContextOption[]>(() => {
    const rawDeals = Array.isArray(dealsQuery.data?.items) ? dealsQuery.data.items : [];
    const out: MeetingContextOption[] = [];
    const seen = new Set<string>();
    for (const entry of rawDeals) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as { id?: unknown; title?: unknown; partyId?: unknown; partyName?: unknown };
      const id = normalizePrefillId(rec.id);
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      const partyId = normalizePrefillId(rec.partyId);
      out.push({
        id,
        label: formatDealLabel(rec.title, rec.partyName, fallbackLabel),
        ...(partyId !== '' ? { partyId } : {}),
      });
    }
    return out;
  }, [dealsQuery.data?.items, fallbackLabel]);

  const missingProject =
    projectsListVisible &&
    normalizedProjectId !== '' &&
    projectsQuery.isSuccess &&
    !baseProjects.some((p) => p.id === normalizedProjectId);

  const missingParty =
    partiesListVisible &&
    normalizedPartyId !== '' &&
    contactsQuery.isSuccess &&
    !baseParties.some((p) => p.id === normalizedPartyId);

  const missingDeal =
    dealsListVisible &&
    normalizedDealId !== '' &&
    dealsQuery.isSuccess &&
    !baseDeals.some((d) => d.id === normalizedDealId);

  const prefilledProjectBase = orpc.projects.get.queryOptions({ input: { id: normalizedProjectId } });
  const prefilledProject = useQuery({
    ...prefilledProjectBase,
    queryKey: [...prefilledProjectBase.queryKey, activeOrg, cacheEpoch],
    ...READ_ONCE,
    enabled: missingProject,
    retry: false,
  });

  const prefilledPartyBase = orpc.crm.contacts.get.queryOptions({ input: { partyId: normalizedPartyId } });
  const prefilledParty = useQuery({
    ...prefilledPartyBase,
    queryKey: [...prefilledPartyBase.queryKey, activeOrg, cacheEpoch],
    ...READ_ONCE,
    enabled: missingParty,
    retry: false,
  });

  const prefilledDealBase = orpc.crm.deals.get.queryOptions({ input: { dealId: normalizedDealId } });
  const prefilledDeal = useQuery({
    ...prefilledDealBase,
    queryKey: [...prefilledDealBase.queryKey, activeOrg, cacheEpoch],
    ...READ_ONCE,
    enabled: missingDeal,
    retry: false,
  });

  // MODULE_OFF from a prefilled single-item lookup hides its picker just like one from the list query.
  const projectsVisible = projectsListVisible && !isModuleOffError(prefilledProject.error);
  const partiesVisible = partiesListVisible && !isModuleOffError(prefilledParty.error);
  const dealsVisible = dealsListVisible && !isModuleOffError(prefilledDeal.error);

  const projects = useMemo<MeetingContextOption[]>(() => {
    if (normalizedProjectId === '' || baseProjects.some((p) => p.id === normalizedProjectId)) {
      return baseProjects;
    }
    const resolvedName = sanitizeContextText(prefilledProject.data?.name);
    return [{ id: normalizedProjectId, label: resolvedName !== '' ? resolvedName : fallbackLabel }, ...baseProjects];
  }, [baseProjects, normalizedProjectId, prefilledProject.data?.name, fallbackLabel]);

  const parties = useMemo<MeetingContextOption[]>(() => {
    if (normalizedPartyId === '' || baseParties.some((p) => p.id === normalizedPartyId)) {
      return baseParties;
    }
    const resolvedName = sanitizeContextText(prefilledParty.data?.name);
    return [{ id: normalizedPartyId, label: resolvedName !== '' ? resolvedName : fallbackLabel }, ...baseParties];
  }, [baseParties, normalizedPartyId, prefilledParty.data?.name, fallbackLabel]);

  const prefilledDealPartyId = normalizePrefillId(
    (prefilledDeal.data as { partyId?: unknown } | undefined)?.partyId,
  );
  const deals = useMemo<MeetingContextOption[]>(() => {
    if (normalizedDealId === '' || baseDeals.some((d) => d.id === normalizedDealId)) {
      return baseDeals;
    }
    const resolvedLabel = formatDealLabel(prefilledDeal.data?.title, prefilledDeal.data?.partyName, fallbackLabel);
    return [
      {
        id: normalizedDealId,
        label: resolvedLabel,
        ...(prefilledDealPartyId !== '' ? { partyId: prefilledDealPartyId } : {}),
      },
      ...baseDeals,
    ];
  }, [baseDeals, normalizedDealId, prefilledDeal.data?.title, prefilledDeal.data?.partyName, prefilledDealPartyId, fallbackLabel]);

  const projectsError =
    projectsVisible && projectsQuery.isError && !isModuleOffError(projectsQuery.error) ? projectsQuery.error : null;
  const partiesError =
    partiesVisible && contactsQuery.isError && !isModuleOffError(contactsQuery.error) ? contactsQuery.error : null;
  const dealsError =
    dealsVisible && dealsQuery.isError && !isModuleOffError(dealsQuery.error) ? dealsQuery.error : null;

  const mountedRef = useRef(true);
  const retryingRef = useRef(false);
  const retryTokenRef = useRef(0);
  const retryScopeRef = useRef(scopeKey);
  const [retrySnapshot, setRetrySnapshot] = useState<{
    scopeKey: string;
    projectsError: unknown;
    partiesError: unknown;
    dealsError: unknown;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      retryTokenRef.current += 1;
      retryingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (retryScopeRef.current !== scopeKey) {
      retryScopeRef.current = scopeKey;
      retryTokenRef.current += 1;
      retryingRef.current = false;
      setRetrySnapshot(null);
    }
  }, [scopeKey]);

  const activeRetrySnapshot = retrySnapshot !== null && retrySnapshot.scopeKey === scopeKey ? retrySnapshot : null;
  const effectiveProjectsError = projectsVisible ? (projectsError ?? activeRetrySnapshot?.projectsError ?? null) : null;
  const effectivePartiesError = partiesVisible ? (partiesError ?? activeRetrySnapshot?.partiesError ?? null) : null;
  const effectiveDealsError = dealsVisible ? (dealsError ?? activeRetrySnapshot?.dealsError ?? null) : null;
  const loadError = effectiveProjectsError ?? effectivePartiesError ?? effectiveDealsError;

  const retryStateRef = useRef({
    projectsError: effectiveProjectsError,
    partiesError: effectivePartiesError,
    dealsError: effectiveDealsError,
    refetchProjects: projectsQuery.refetch,
    refetchContacts: contactsQuery.refetch,
    refetchDeals: dealsQuery.refetch,
  });
  retryStateRef.current = {
    projectsError: effectiveProjectsError,
    partiesError: effectivePartiesError,
    dealsError: effectiveDealsError,
    refetchProjects: projectsQuery.refetch,
    refetchContacts: contactsQuery.refetch,
    refetchDeals: dealsQuery.refetch,
  };

  const retry = useCallback(async () => {
    if (readActiveOrgSlug() !== activeOrg || getCacheEpoch(qc) !== cacheEpoch) return;
    if (retryingRef.current && retryScopeRef.current === scopeKey) return;
    const latest = retryStateRef.current;
    const hasProjectsErr = latest.projectsError !== null;
    const hasPartiesErr = latest.partiesError !== null;
    const hasDealsErr = latest.dealsError !== null;
    if (!hasProjectsErr && !hasPartiesErr && !hasDealsErr) return;

    const token = (retryTokenRef.current += 1);
    retryScopeRef.current = scopeKey;
    retryingRef.current = true;
    if (mountedRef.current) {
      setRetrySnapshot({
        scopeKey,
        projectsError: latest.projectsError,
        partiesError: latest.partiesError,
        dealsError: latest.dealsError,
      });
    }
    try {
      const tasks: Array<Promise<unknown>> = [];
      if (hasProjectsErr) tasks.push(Promise.resolve().then(() => latest.refetchProjects()));
      if (hasPartiesErr) tasks.push(Promise.resolve().then(() => latest.refetchContacts()));
      if (hasDealsErr) tasks.push(Promise.resolve().then(() => latest.refetchDeals()));
      await Promise.allSettled(tasks);
    } finally {
      if (retryTokenRef.current === token) {
        retryingRef.current = false;
        if (mountedRef.current) {
          setRetrySnapshot((prev) => (prev !== null && prev.scopeKey === scopeKey ? null : prev));
        }
      }
    }
  }, [activeOrg, cacheEpoch, qc, scopeKey]);

  return {
    projectsVisible,
    partiesVisible,
    dealsVisible,
    projects,
    parties,
    deals,
    loadError,
    projectsError: effectiveProjectsError,
    partiesError: effectivePartiesError,
    dealsError: effectiveDealsError,
    isRetrying: activeRetrySnapshot !== null,
    scopeKey,
    retry,
  };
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
  const tCommon = useTranslations('common');
  const reactId = useId();
  const safeReactId = reactId.replace(UNSAFE_ID_PREFIX_RE, '_') || 'ctx';
  const safePrefix = sanitizeIdPrefix(idPrefix, `meeting-context-${safeReactId}`);
  const hintId = `${safePrefix}-hint-${safeReactId}`;
  const errorAlertId = `${safePrefix}-error-${safeReactId}`;

  const [localRetrying, setLocalRetrying] = useState(false);
  const retryingRef = useRef(false);
  const retryTokenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      retryTokenRef.current += 1;
      retryingRef.current = false;
    };
  }, []);

  useEffect(() => {
    retryTokenRef.current += 1;
    retryingRef.current = false;
    setLocalRetrying(false);
  }, [data.scopeKey]);

  const rawFallback = sanitizeContextText(t('record.context.selectedFallback'));
  const fallbackLabel = rawFallback !== '' ? rawFallback : '...';

  const projects = useMemo(() => normalizeOptions(data.projects, fallbackLabel), [data.projects, fallbackLabel]);
  const parties = useMemo(() => normalizeOptions(data.parties, fallbackLabel), [data.parties, fallbackLabel]);
  const deals = useMemo(() => normalizeOptions(data.deals, fallbackLabel), [data.deals, fallbackLabel]);

  const { projectsVisible, partiesVisible, dealsVisible } = data;
  if (!projectsVisible && !partiesVisible && !dealsVisible) return null;

  const selectedProjectId = normalizePrefillId(value?.projectId);
  const selectedPartyId = normalizePrefillId(value?.partyId);
  const selectedDealId = normalizePrefillId(value?.dealId);

  const visibleProjectsError =
    projectsVisible && data.projectsError !== undefined && data.projectsError !== null && !isModuleOffError(data.projectsError)
      ? data.projectsError
      : null;
  const visiblePartiesError =
    partiesVisible && data.partiesError !== undefined && data.partiesError !== null && !isModuleOffError(data.partiesError)
      ? data.partiesError
      : null;
  const visibleDealsError =
    dealsVisible && data.dealsError !== undefined && data.dealsError !== null && !isModuleOffError(data.dealsError)
      ? data.dealsError
      : null;
  const rawLoadError =
    data.loadError !== undefined && data.loadError !== null && !isModuleOffError(data.loadError) ? data.loadError : null;
  const visibleLoadError = rawLoadError ?? visibleProjectsError ?? visiblePartiesError ?? visibleDealsError;
  const errorText = visibleLoadError !== null ? safeErrorText(visibleLoadError) : '';
  const hasLoadError = visibleLoadError !== null && errorText !== '';
  const projectsHasError = hasLoadError && visibleProjectsError !== null;
  const partiesHasError = hasLoadError && visiblePartiesError !== null;
  const dealsHasError = hasLoadError && visibleDealsError !== null;
  const isRetrying = Boolean(data.isRetrying) || localRetrying;

  const safeLockedHint = sanitizeContextText(lockedHint);
  const hintText = safeLockedHint !== '' ? safeLockedHint : t('record.context.hint');

  const handleRetry = () => {
    if (disabled || retryingRef.current || !data.retry) return;
    const token = (retryTokenRef.current += 1);
    retryingRef.current = true;
    setLocalRetrying(true);
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(data.retry());
    } catch {
      if (retryTokenRef.current === token) {
        retryingRef.current = false;
        if (mountedRef.current) setLocalRetrying(false);
      }
      return;
    }
    void pending
      .catch(() => undefined)
      .finally(() => {
        if (retryTokenRef.current === token) {
          retryingRef.current = false;
          if (mountedRef.current) setLocalRetrying(false);
        }
      });
  };

  const gridClass = columns === 2 ? 'grid min-w-0 gap-3 sm:grid-cols-2' : 'grid min-w-0 gap-3 sm:grid-cols-3';
  const describedBy = (fieldHasError: boolean) => (fieldHasError ? `${hintId} ${errorAlertId}` : hintId);

  return (
    <section
      aria-labelledby={`${safePrefix}-heading`}
      aria-describedby={hasLoadError ? errorAlertId : undefined}
      className="min-w-0 space-y-3 rounded-lg border border-border bg-muted/20 p-4"
      data-testid={`${safePrefix}-section`}
    >
      <div className="space-y-0.5">
        <h2 id={`${safePrefix}-heading`} className="text-sm font-medium text-foreground">
          {t('record.context.title')}
        </h2>
        <p id={hintId} className="text-xs text-muted-foreground">
          {hintText}
        </p>
      </div>
      {hasLoadError && (
        <div
          id={errorAlertId}
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          data-testid={`${safePrefix}-error`}
        >
          <p className="min-w-0 flex-1">{errorText}</p>
          {data.retry && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={isRetrying}
              disabled={disabled || isRetrying}
              className={`min-h-11 shrink-0 ${PHONE_TARGET}`}
              onClick={handleRetry}
              data-testid={`${safePrefix}-retry`}
            >
              {tCommon('retry')}
            </Button>
          )}
        </div>
      )}
      <div className={gridClass}>
        {projectsVisible && (
          <div className="min-w-0 space-y-1">
            <Label htmlFor={`${safePrefix}-project`} className={PHONE_TARGET}>
              {t('record.context.project')}
            </Label>
            <NativeSelect
              id={`${safePrefix}-project`}
              className="w-full min-w-0 max-md:min-h-11"
              value={selectedProjectId}
              disabled={disabled}
              aria-describedby={describedBy(projectsHasError)}
              onChange={(e) => {
                const next = normalizePrefillId(e.target.value);
                onChange((prev) => ({ ...prev, projectId: next }));
              }}
              data-testid={`${safePrefix}-project`}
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
            <Label htmlFor={`${safePrefix}-party`} className={PHONE_TARGET}>
              {t('record.context.party')}
            </Label>
            <NativeSelect
              id={`${safePrefix}-party`}
              className="w-full min-w-0 max-md:min-h-11"
              value={selectedPartyId}
              disabled={disabled}
              aria-describedby={describedBy(partiesHasError)}
              onChange={(e) => {
                const next = e.target.value;
                onChange((prev) => reconcilePartyChange(prev, next, deals));
              }}
              data-testid={`${safePrefix}-party`}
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
            <Label htmlFor={`${safePrefix}-deal`} className={PHONE_TARGET}>
              {t('record.context.deal')}
            </Label>
            <NativeSelect
              id={`${safePrefix}-deal`}
              className="w-full min-w-0 max-md:min-h-11"
              value={selectedDealId}
              disabled={disabled}
              aria-describedby={describedBy(dealsHasError)}
              onChange={(e) => {
                const next = normalizePrefillId(e.target.value);
                onChange((prev) => ({ ...prev, dealId: next }));
              }}
              data-testid={`${safePrefix}-deal`}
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
