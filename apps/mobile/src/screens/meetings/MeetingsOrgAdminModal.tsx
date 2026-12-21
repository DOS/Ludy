// SPDX-License-Identifier: AGPL-3.0-only
// Owner/Admin Meetings Governance Modal for MeetingsListScreen (#9817, Refs #4889, Slice 3y):
// Strictly hidden and fires zero RPCs for `member` and `viewer`. Works 100% with AI off.
// (1) Org Glossary CRUD (`meetings.glossary.{list,add,update,remove}`, max 60 terms, PII privacy notice),
// (2) Org External Minutes Links Governance (`meetings.minutesLink.switch.{get,set}`, `orgList`, `revoke`,
//     strictly respecting RLS null meetingTitle/views/firstViewedAt when `!canOpenMeeting`).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Modal, ScrollView, Text, TextInput, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  DangerButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import type { MeetingSettings, MeetingConsentPolicyState, MeetingMinutesEsignState } from './slice3z-model.ts';
import type { MinutesTemplateView } from './model.ts';
import { MeetingsOrgSettingsTab } from './MeetingsOrgSettingsTab.tsx';
import { MeetingsOrgTemplatesTab } from './MeetingsOrgTemplatesTab.tsx';
import {
  loadOrgSettingsGovernance,
  setOrgSettings,
  setOrgConsentPolicy,
  setOrgMinutesEsign,
  loadOrgAdminTemplates,
  createOrgTemplate,
  updateOrgTemplate,
  archiveOrgTemplate,
  addOrgGlossaryTerm,
  loadOrgGlossaryTerms,
  loadOrgMinutesLinksGovernance,
  removeOrgGlossaryTerm,
  revokeMeetingMinutesLink,
  setOrgMinutesLinkSwitch,
  updateOrgGlossaryTerm,
  type MeetingActionFailureReason,
} from './actions.ts';
import { clearRevokedMeetingsQueries, safeMeetingErrorKey } from './model.ts';
import {
  canManageOrgMeetingsAdmin,
  filterGlossaryTerms,
  filterOrgMinutesLinks,
  GLOSSARY_TERM_DIGITS_MAX,
  GLOSSARY_TERM_MAX,
  GLOSSARY_TERMS_MAX,
  summarizeOrgMinutesLinks,
  validateGlossaryTermInput,
  type GlossaryTermProblemCode,
  type GlossaryTerms,
  type GlossaryTermView,
  type OrgMinutesLinkFilter,
  type OrgMinutesLinksGovernanceState,
} from './slice3y-model.ts';

interface MeetingsOrgAdminModalProps {
  visible: boolean;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  onClose: () => void;
  onOpenMeeting: (meetingId: string) => void;
  onScopeRevoked: (reason: 'module-disabled' | 'auth') => void;
}

type AdminTab = 'glossary' | 'links' | 'settings' | 'templates';

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  code?: string | null;
};

interface FeedbackNotice {
  tone: 'info' | 'danger';
  text: string;
}

const LONE_SURROGATE_SOURCE =
  '[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]';
const LONE_SURROGATE_RE = new RegExp(LONE_SURROGATE_SOURCE, 'g');
const LONE_SURROGATE_TEST_RE = new RegExp(LONE_SURROGATE_SOURCE);
const STRIP_ADMIN_DISPLAY_CHARS_SOURCE =
  '[\\p{Cc}\\p{Cf}\\u034f\\u115f\\u1160\\u180b-\\u180e\\u2800\\u3164\\uffa0\\u{e0000}-\\u{e007f}]';
const STRIP_ADMIN_DISPLAY_CHARS_RE = new RegExp(STRIP_ADMIN_DISPLAY_CHARS_SOURCE, 'gu');
const STRIP_ADMIN_DISPLAY_CHARS_TEST_RE = new RegExp(STRIP_ADMIN_DISPLAY_CHARS_SOURCE, 'u');
const ADMIN_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

export function sanitizeAdminDisplayText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(/[\r\n\t\u0085\u2028\u2029]+/gu, ' ')
    .replace(STRIP_ADMIN_DISPLAY_CHARS_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function clampGlossaryCapacityNow(count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0;
  return Math.min(GLOSSARY_TERMS_MAX, Math.floor(count));
}

export function formatAdminDateTime(iso: string, locale: Locale): string {
  if (
    typeof iso !== 'string' ||
    LONE_SURROGATE_TEST_RE.test(iso) ||
    STRIP_ADMIN_DISPLAY_CHARS_TEST_RE.test(iso)
  ) {
    return '-';
  }
  const trimmed = iso.trim();
  const match = ADMIN_ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3] || !match[4] || !match[5] || !match[6]) {
    return '-';
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    year < 100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return '-';
  }
  const utcDayMs = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(utcDayMs)) return '-';
  const probe = new Date(utcDayMs);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return '-';
  }
  if (match[9] !== undefined) {
    const offsetHour = Number(match[9]);
    const offsetMinute = match[10] !== undefined ? Number(match[10]) : 0;
    if (offsetHour > 23 || offsetMinute > 59) return '-';
  }
  const normalizedIso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${
    match[7] ? `.${match[7].slice(0, 3)}` : ''
  }${match[8] ? `${match[8]}${match[9]}:${match[10]}` : 'Z'}`;
  const date = new Date(normalizedIso);
  if (!Number.isFinite(date.getTime())) return '-';
  try {
    return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  } catch {
    return `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}`;
  }
}

function glossaryProblemMessage(problem: GlossaryTermProblemCode): string {
  switch (problem) {
    case 'empty':
      return t('meetings.admin.glossary.validation.empty');
    case 'too-long':
      return t('meetings.admin.glossary.validation.tooLong', { max: String(GLOSSARY_TERM_MAX) });
    case 'control':
      return t('meetings.admin.glossary.validation.control');
    case 'no-letter':
      return t('meetings.admin.glossary.validation.noLetter');
    case 'contact-or-url':
      return t('meetings.admin.glossary.validation.contactOrUrl');
    case 'too-many-digits':
      return t('meetings.admin.glossary.validation.tooManyDigits', {
        max: String(GLOSSARY_TERM_DIGITS_MAX),
      });
    case 'duplicate':
      return t('meetings.admin.glossary.validation.duplicate');
  }
}

export function MeetingsOrgAdminModal(props: MeetingsOrgAdminModalProps) {
  const {
    visible,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly,
    onClose,
    onOpenMeeting,
    onScopeRevoked,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const canManage = canManageOrgMeetingsAdmin({ role });
  const hasValidTenantIds =
    serverUrl.trim() !== '' &&
    orgSlug.trim() !== '' &&
    userId !== null &&
    userId.trim() !== '';
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;

  const [activeTab, setActiveTab] = useState<AdminTab>('glossary');
  const [adminForbidden, setAdminForbidden] = useState(false);
  const [settingsFeedback, setSettingsFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  const [templatesFeedback, setTemplatesFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  

  // Glossary state
  const [glossarySearch, setGlossarySearch] = useState('');
  const [newTermText, setNewTermText] = useState('');
  const [addingTerm, setAddingTerm] = useState(false);
  const [editingTermId, setEditingTermId] = useState<string | null>(null);
  const [editingTermText, setEditingTermText] = useState('');
  const [savingEditId, setSavingEditId] = useState<string | null>(null);
  const [confirmRemoveTermId, setConfirmRemoveTermId] = useState<string | null>(null);
  const [removingTermId, setRemovingTermId] = useState<string | null>(null);
  const [glossaryFeedback, setGlossaryFeedback] = useState<FeedbackNotice | null>(null);

  // Org minutes links state
  const [confirmSwitchTarget, setConfirmSwitchTarget] = useState<boolean | null>(null);
  const [savingSwitch, setSavingSwitch] = useState(false);
  const [linkFilter, setLinkFilter] = useState<OrgMinutesLinkFilter>('all');
  const [confirmRevokeLinkId, setConfirmRevokeLinkId] = useState<string | null>(null);
  const [revokingLinkId, setRevokingLinkId] = useState<string | null>(null);
  const [linksFeedback, setLinksFeedback] = useState<FeedbackNotice | null>(null);

  // Independent action sequence refs and synchronous tap-lock refs
  const mountedRef = useRef(true);
  const revokedRef = useRef(false);
  const glossaryAddSeqRef = useRef(0);
  const glossaryAddInFlightRef = useRef(false);
  const retentionSaveSeqRef = useRef(0);
  const consentSaveSeqRef = useRef(0);
  const esignSaveSeqRef = useRef(0);
  const templatesSaveSeqRef = useRef(0);
  const retentionSavingRef = useRef(false);
  const consentSavingRef = useRef(false);
  const esignSavingRef = useRef(false);
  const templatesSavingRef = useRef(false);
  const glossaryEditSeqRef = useRef(0);
  const glossaryEditInFlightRef = useRef(false);
  const glossaryRemoveSeqRef = useRef(0);
  const glossaryRemoveInFlightRef = useRef(false);
  const switchSetSeqRef = useRef(0);
  const switchSetInFlightRef = useRef(false);
  const revokeLinkSeqRef = useRef(0);
  const revokeLinkInFlightRef = useRef(false);
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onScopeRevokedRef = useRef(onScopeRevoked);
  onScopeRevokedRef.current = onScopeRevoked;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      glossaryAddInFlightRef.current = false;
      glossaryEditInFlightRef.current = false;
      glossaryRemoveInFlightRef.current = false;
      switchSetInFlightRef.current = false;
      revokeLinkInFlightRef.current = false;
      retentionSavingRef.current = false;
      consentSavingRef.current = false;
      esignSavingRef.current = false;
      templatesSavingRef.current = false;
    };
  }, []);

  function resetTransientState() {
    glossaryAddSeqRef.current += 1;
    glossaryEditSeqRef.current += 1;
    glossaryRemoveSeqRef.current += 1;
    switchSetSeqRef.current += 1;
    revokeLinkSeqRef.current += 1;
    glossaryAddInFlightRef.current = false;
    glossaryEditInFlightRef.current = false;
    glossaryRemoveInFlightRef.current = false;
    switchSetInFlightRef.current = false;
    revokeLinkInFlightRef.current = false;
    setAdminForbidden(false);
    setGlossarySearch('');
    setNewTermText('');
    setAddingTerm(false);
    setEditingTermId(null);
    setEditingTermText('');
    setSavingEditId(null);
    setConfirmRemoveTermId(null);
    setRemovingTermId(null);
    setGlossaryFeedback(null);
    setConfirmSwitchTarget(null);
    setSavingSwitch(false);
    setLinkFilter('all');
    setConfirmRevokeLinkId(null);
    setRevokingLinkId(null);
    setLinksFeedback(null);
    setSettingsFeedback(null);
    setTemplatesFeedback(null);
    retentionSaveSeqRef.current += 1;
    consentSaveSeqRef.current += 1;
    esignSaveSeqRef.current += 1;
    templatesSaveSeqRef.current += 1;
    retentionSavingRef.current = false;
    consentSavingRef.current = false;
    esignSavingRef.current = false;
    templatesSavingRef.current = false;
  }

  const glossaryQueryKey = useMemo(
    () => ['meetings', 'glossary', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );
  const orgLinksQueryKey = useMemo(
    () => ['meetings', 'org-minutes-links', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );
  const orgSettingsQueryKey = useMemo(
    () => ['meetings', 'org-settings', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );
  const adminTemplatesQueryKey = useMemo(
    () => ['meetings', 'admin-templates', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );

  useEffect(() => {
    resetTransientState();
    setActiveTab('glossary');
  }, [currentScope]);

  useEffect(() => {
    if (!visible) {
      resetTransientState();
    }
  }, [visible]);

  useEffect(() => {
    if (visible) {
      revokedRef.current = false;
    }
  }, [visible, currentScope]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const sameTenant =
        cur.status === 'active' &&
        serverUrl.trim() !== '' &&
        orgSlug.trim() !== '' &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        userId !== null &&
        bound !== null &&
        userId.trim() !== '' &&
        bound === userId;
      const sameOnlineTenant = sameTenant && !cur.readOnly && !epochChanged;
      if (!sameOnlineTenant) {
        glossaryAddSeqRef.current += 1;
        glossaryEditSeqRef.current += 1;
        glossaryRemoveSeqRef.current += 1;
        switchSetSeqRef.current += 1;
        revokeLinkSeqRef.current += 1;
        glossaryAddInFlightRef.current = false;
        glossaryEditInFlightRef.current = false;
        glossaryRemoveInFlightRef.current = false;
        switchSetInFlightRef.current = false;
        revokeLinkInFlightRef.current = false;
        retentionSaveSeqRef.current += 1;
        consentSaveSeqRef.current += 1;
        esignSaveSeqRef.current += 1;
        templatesSaveSeqRef.current += 1;
        retentionSavingRef.current = false;
        consentSavingRef.current = false;
        esignSavingRef.current = false;
        templatesSavingRef.current = false;
        if (!sameTenant || epochChanged) {
          qc.removeQueries({ queryKey: glossaryQueryKey, exact: true });
          qc.removeQueries({ queryKey: orgLinksQueryKey, exact: true });
          qc.removeQueries({ queryKey: orgSettingsQueryKey, exact: true });
          qc.removeQueries({ queryKey: adminTemplatesQueryKey, exact: true });
        }
        if (mountedRef.current) {
          resetTransientState();
          if ((!sameTenant || epochChanged) && visibleRef.current) {
            onCloseRef.current();
          }
        }
      }
    });
  }, [
    serverUrl,
    orgSlug,
    userId,
    qc,
    glossaryQueryKey,
    orgLinksQueryKey,
    orgSettingsQueryKey,
    adminTemplatesQueryKey,
  ]);

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      serverUrl.trim() !== '' &&
      orgSlug.trim() !== '' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      userId !== null &&
      bound !== null &&
      userId.trim() !== '' &&
      bound === userId
    );
  }

  function createFencedKernelErrorHandler(
    activeScope: string,
    startEpoch: number,
    options?: { signal?: AbortSignal; isSeqCurrent?: () => boolean },
  ): (err: unknown) => void {
    return (err: unknown) => {
      if (
        mountedRef.current &&
        scopeRef.current === activeScope &&
        isSameOnlineTenantEpoch(startEpoch) &&
        !options?.signal?.aborted &&
        (options?.isSeqCurrent ? options.isSeqCurrent() : true)
      ) {
        void session.reportKernelError(err);
      }
    };
  }

  function handleScopeRevoked(reason: 'module-disabled' | 'auth') {
    if (revokedRef.current) return;
    revokedRef.current = true;
    void Promise.resolve(meetingsCache.clearScope({ serverUrl, orgSlug, userId })).catch(() => {});
    clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
    if (!mountedRef.current) return;
    resetTransientState();
    onScopeRevokedRef.current(reason);
    onCloseRef.current();
  }

  function handleAdminOutcomeFailure(outcome: {
    reason: MeetingActionFailureReason;
    code?: string | null;
  }): boolean {
    if (outcome.reason === 'module-disabled') {
      handleScopeRevoked('module-disabled');
      return true;
    }
    if (outcome.reason === 'auth') {
      if (outcome.code === 'FORBIDDEN') {
        qc.removeQueries({ queryKey: glossaryQueryKey, exact: true });
        qc.removeQueries({ queryKey: orgLinksQueryKey, exact: true });
        qc.removeQueries({ queryKey: orgSettingsQueryKey, exact: true });
        qc.removeQueries({ queryKey: adminTemplatesQueryKey, exact: true });
        qc.removeQueries({ queryKey: ['meetings', 'consent-policy', serverUrl, orgSlug] });
        qc.removeQueries({ queryKey: ['meetings', 'minutes-esign', serverUrl, orgSlug] });
        if (mountedRef.current) {
          setAdminForbidden(true);
        }
        return true;
      }
      handleScopeRevoked('auth');
      return true;
    }
    return false;
  }

  const queriesEnabled = visible && canManage && !isReadOnly && !adminForbidden && hasValidTenantIds;

  const glossaryQuery = useQuery<GlossaryTerms, QueryReasonError>({
    queryKey: glossaryQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = scopeRef.current;
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      const outcome = await loadOrgGlossaryTerms(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, { signal }),
        },
        { role },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        handleAdminOutcomeFailure(outcome);
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          code: outcome.code ?? null,
        });
      }
      return outcome.value;
    },
    enabled: queriesEnabled,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  // Sensitive read (`orgList` is `sensitive: true`): only fetch when External Links tab is active, never refetch on window focus.
  const orgLinksQuery = useQuery<OrgMinutesLinksGovernanceState, QueryReasonError>({
    queryKey: orgLinksQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = scopeRef.current;
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      const outcome = await loadOrgMinutesLinksGovernance(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, { signal }),
        },
        { role },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        handleAdminOutcomeFailure(outcome);
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          code: outcome.code ?? null,
        });
      }
      return outcome.value;
    },
    enabled: queriesEnabled && activeTab === 'links',
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const orgSettingsQuery = useQuery<{ settings: MeetingSettings; consentPolicy: MeetingConsentPolicyState; minutesEsign: MeetingMinutesEsignState }, QueryReasonError>({
    queryKey: orgSettingsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = scopeRef.current;
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      const outcome = await loadOrgSettingsGovernance(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, { signal }),
        },
        { role },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        handleAdminOutcomeFailure(outcome);
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          code: outcome.code ?? null,
        });
      }
      return outcome.value;
    },
    enabled: queriesEnabled && activeTab === 'settings',
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const adminTemplatesQuery = useQuery<{ templates: MinutesTemplateView[] }, QueryReasonError>({
    queryKey: adminTemplatesQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = scopeRef.current;
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      const outcome = await loadOrgAdminTemplates(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, { signal }),
        },
        { role },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        handleAdminOutcomeFailure(outcome);
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          code: outcome.code ?? null,
        });
      }
      return outcome.value;
    },
    enabled: queriesEnabled && activeTab === 'templates',
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const terms = glossaryQuery.data?.terms ?? [];
  const filteredTerms = useMemo(
    () => filterGlossaryTerms(terms, glossarySearch),
    [terms, glossarySearch],
  );

  const newTermValidation = useMemo(
    () => (newTermText.trim().length > 0 ? validateGlossaryTermInput(newTermText, terms) : null),
    [newTermText, terms],
  );

  const editTermValidation = useMemo(
    () =>
      editingTermId !== null
        ? validateGlossaryTermInput(editingTermText, terms, editingTermId)
        : null,
    [editingTermId, editingTermText, terms],
  );

  const linksData = orgLinksQuery.data;
  const orgLinks = linksData?.items ?? [];
  const linksSummary = useMemo(() => summarizeOrgMinutesLinks(orgLinks), [orgLinks]);
  const filteredLinks = useMemo(
    () => filterOrgMinutesLinks(orgLinks, linkFilter),
    [orgLinks, linkFilter],
  );

  async function handleAddTerm() {
    if (
      !mountedRef.current ||
      !canManage ||
      !hasValidTenantIds ||
      isReadOnly ||
      adminForbidden ||
      addingTerm ||
      glossaryAddInFlightRef.current
    ) {
      return;
    }
    if (terms.length >= GLOSSARY_TERMS_MAX) return;
    const validation = validateGlossaryTermInput(newTermText, terms);
    if (!validation.ok) {
      setGlossaryFeedback({ tone: 'danger', text: glossaryProblemMessage(validation.problem) });
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameOnlineTenantEpoch(startEpoch)) return;
    const seq = ++glossaryAddSeqRef.current;
    glossaryAddInFlightRef.current = true;
    setAddingTerm(true);
    setGlossaryFeedback(null);

    try {
      const outcome = await addOrgGlossaryTerm(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, {
            isSeqCurrent: () => glossaryAddSeqRef.current === seq,
          }),
        },
        { term: validation.term, role },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        glossaryAddSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (handleAdminOutcomeFailure(outcome)) return;
        if (outcome.reason === 'glossary-term-taken' || outcome.reason === 'glossary-max') {
          void qc.invalidateQueries({ queryKey: glossaryQueryKey, exact: true });
        }
        setGlossaryFeedback({ tone: 'danger', text: t(safeMeetingErrorKey(outcome.reason)) });
        return;
      }
      setNewTermText('');
      setGlossaryFeedback({ tone: 'info', text: t('meetings.admin.glossary.added') });
      void qc.invalidateQueries({ queryKey: glossaryQueryKey, exact: true });
    } finally {
      if (scopeRef.current === activeScope && glossaryAddSeqRef.current === seq) {
        glossaryAddInFlightRef.current = false;
        if (mountedRef.current) {
          setAddingTerm(false);
        }
      }
    }
  }

  function handleStartEditTerm(entry: GlossaryTermView) {
    setConfirmRemoveTermId(null);
    setEditingTermId(entry.id);
    setEditingTermText(sanitizeAdminDisplayText(entry.term));
    setGlossaryFeedback(null);
  }

  async function handleSaveEditTerm(termId: string) {
    if (
      !mountedRef.current ||
      !canManage ||
      !hasValidTenantIds ||
      isReadOnly ||
      adminForbidden ||
      savingEditId !== null ||
      glossaryEditInFlightRef.current
    ) {
      return;
    }
    const validation = validateGlossaryTermInput(editingTermText, terms, termId);
    if (!validation.ok) {
      setGlossaryFeedback({ tone: 'danger', text: glossaryProblemMessage(validation.problem) });
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameOnlineTenantEpoch(startEpoch)) return;
    const seq = ++glossaryEditSeqRef.current;
    glossaryEditInFlightRef.current = true;
    setSavingEditId(termId);
    setGlossaryFeedback(null);

    try {
      const outcome = await updateOrgGlossaryTerm(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, {
            isSeqCurrent: () => glossaryEditSeqRef.current === seq,
          }),
        },
        { termId, term: validation.term, role },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        glossaryEditSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (handleAdminOutcomeFailure(outcome)) return;
        if (
          outcome.reason === 'glossary-term-taken' ||
          outcome.reason === 'glossary-term-not-found'
        ) {
          void qc.invalidateQueries({ queryKey: glossaryQueryKey, exact: true });
        }
        setGlossaryFeedback({ tone: 'danger', text: t(safeMeetingErrorKey(outcome.reason)) });
        return;
      }
      setEditingTermId(null);
      setEditingTermText('');
      setGlossaryFeedback({ tone: 'info', text: t('meetings.admin.glossary.saved') });
      void qc.invalidateQueries({ queryKey: glossaryQueryKey, exact: true });
    } finally {
      if (scopeRef.current === activeScope && glossaryEditSeqRef.current === seq) {
        glossaryEditInFlightRef.current = false;
        if (mountedRef.current) {
          setSavingEditId(null);
        }
      }
    }
  }

  async function handleConfirmRemoveTerm(termId: string) {
    if (
      !mountedRef.current ||
      !canManage ||
      !hasValidTenantIds ||
      isReadOnly ||
      adminForbidden ||
      removingTermId !== null ||
      glossaryRemoveInFlightRef.current
    ) {
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameOnlineTenantEpoch(startEpoch)) return;
    const seq = ++glossaryRemoveSeqRef.current;
    glossaryRemoveInFlightRef.current = true;
    setRemovingTermId(termId);
    setGlossaryFeedback(null);

    try {
      const outcome = await removeOrgGlossaryTerm(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, {
            isSeqCurrent: () => glossaryRemoveSeqRef.current === seq,
          }),
        },
        { termId, role, confirmed: true },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        glossaryRemoveSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (handleAdminOutcomeFailure(outcome)) return;
        if (outcome.reason === 'glossary-term-not-found') {
          setConfirmRemoveTermId(null);
          void qc.invalidateQueries({ queryKey: glossaryQueryKey, exact: true });
        }
        setGlossaryFeedback({ tone: 'danger', text: t(safeMeetingErrorKey(outcome.reason)) });
        return;
      }
      setConfirmRemoveTermId(null);
      if (editingTermId === termId) {
        setEditingTermId(null);
        setEditingTermText('');
      }
      setGlossaryFeedback({ tone: 'info', text: t('meetings.admin.glossary.removed') });
      void qc.invalidateQueries({ queryKey: glossaryQueryKey, exact: true });
    } finally {
      if (scopeRef.current === activeScope && glossaryRemoveSeqRef.current === seq) {
        glossaryRemoveInFlightRef.current = false;
        if (mountedRef.current) {
          setRemovingTermId(null);
        }
      }
    }
  }

  async function handleConfirmSwitchToggle(nextEnabled: boolean) {
    if (
      !mountedRef.current ||
      !canManage ||
      !hasValidTenantIds ||
      isReadOnly ||
      adminForbidden ||
      savingSwitch ||
      switchSetInFlightRef.current
    ) {
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameOnlineTenantEpoch(startEpoch)) return;
    const seq = ++switchSetSeqRef.current;
    switchSetInFlightRef.current = true;
    setSavingSwitch(true);
    setLinksFeedback(null);

    try {
      const outcome = await setOrgMinutesLinkSwitch(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, {
            isSeqCurrent: () => switchSetSeqRef.current === seq,
          }),
        },
        { enabled: nextEnabled, role, confirmed: true },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        switchSetSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (handleAdminOutcomeFailure(outcome)) return;
        setLinksFeedback({ tone: 'danger', text: t(safeMeetingErrorKey(outcome.reason)) });
        return;
      }
      setConfirmSwitchTarget(null);
      setLinksFeedback({
        tone: 'info',
        text: outcome.value.enabled
          ? t('meetings.admin.links.switchSavedOn')
          : t('meetings.admin.links.switchSavedOff'),
      });
      void qc.invalidateQueries({ queryKey: orgLinksQueryKey, exact: true });
      void qc.invalidateQueries({
        queryKey: ['meetings', 'minutes-link', serverUrl, orgSlug, userId ?? ''],
      });
    } finally {
      if (scopeRef.current === activeScope && switchSetSeqRef.current === seq) {
        switchSetInFlightRef.current = false;
        if (mountedRef.current) {
          setSavingSwitch(false);
        }
      }
    }
  }

  async function handleConfirmRevokeLink(meetingId: string, linkId: string) {
    if (
      !mountedRef.current ||
      !canManage ||
      !hasValidTenantIds ||
      isReadOnly ||
      adminForbidden ||
      revokingLinkId !== null ||
      revokeLinkInFlightRef.current
    ) {
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameOnlineTenantEpoch(startEpoch)) return;
    const seq = ++revokeLinkSeqRef.current;
    revokeLinkInFlightRef.current = true;
    setRevokingLinkId(linkId);
    setLinksFeedback(null);

    try {
      const outcome = await revokeMeetingMinutesLink(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, {
            isSeqCurrent: () => revokeLinkSeqRef.current === seq,
          }),
        },
        { meetingId, linkId, isRecorder: false, role, confirmed: true },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        revokeLinkSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (handleAdminOutcomeFailure(outcome)) return;
        if (outcome.reason === 'minutes-link-not-found') {
          setConfirmRevokeLinkId(null);
          void qc.invalidateQueries({ queryKey: orgLinksQueryKey, exact: true });
        }
        setLinksFeedback({ tone: 'danger', text: t(safeMeetingErrorKey(outcome.reason)) });
        return;
      }
      setConfirmRevokeLinkId(null);
      setLinksFeedback({ tone: 'info', text: t('meetings.admin.links.revoked') });
      void qc.invalidateQueries({ queryKey: orgLinksQueryKey, exact: true });
      void qc.invalidateQueries({
        queryKey: ['meetings', 'minutes-link', serverUrl, orgSlug, userId ?? ''],
      });
    } finally {
      if (scopeRef.current === activeScope && revokeLinkSeqRef.current === seq) {
        revokeLinkInFlightRef.current = false;
        if (mountedRef.current) {
          setRevokingLinkId(null);
        }
      }
    }
  }

  if (!canManage) return null;

  const isStaleQueryError = (err: QueryReasonError | null): boolean =>
    err !== null && (err.message === 'stale-session' || err.name === 'AbortError');

  const capacityNow = clampGlossaryCapacityNow(terms.length);
  const capacityRatio = Math.min(1, Math.max(0, capacityNow / GLOSSARY_TERMS_MAX));
  const capacityWidthPct = `${Math.round(capacityRatio * 100)}%` as const;
  const capacityToneColor =
    terms.length >= GLOSSARY_TERMS_MAX
      ? palette.danger
      : terms.length >= GLOSSARY_TERMS_MAX - 5
        ? palette.warning
        : palette.primary;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View style={[styles.screen, { backgroundColor: palette.background }]}>
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <View style={styles.row}>
            <Title>{t('meetings.admin.modalTitle')}</Title>
            <SecondaryButton label={t('meetings.admin.close')} onPress={onClose} />
          </View>
          <Body tone="muted">{t('meetings.admin.modalSubtitle')}</Body>

          {isReadOnly ? (
            <View accessibilityLiveRegion="polite">
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.admin.offlineBanner')}</Body>
              </Banner>
            </View>
          ) : null}

          {adminForbidden ? (
            <View accessibilityRole="alert" accessibilityLiveRegion="polite">
              <Banner tone="danger">
                <Body tone="danger">{t('meetings.admin.forbiddenBanner')}</Body>
              </Banner>
            </View>
          ) : (
            <>
              <View style={styles.actionsRow} accessibilityRole="tablist">
                <ChoiceChip
                  accessibilityRole="tab"
                  label={
                    glossaryQuery.data
                      ? t('meetings.admin.tabGlossary', {
                          count: String(terms.length),
                          max: String(GLOSSARY_TERMS_MAX),
                        })
                      : t('meetings.admin.tabGlossaryPlain')
                  }
                  selected={activeTab === 'glossary'}
                  onPress={() => setActiveTab('glossary')}
                />
                <ChoiceChip
                  accessibilityRole="tab"
                  label={
                    linksData
                      ? t('meetings.admin.tabLinks', {
                          count: String(orgLinks.length),
                        })
                      : t('meetings.admin.tabLinksPlain')
                  }
                  selected={activeTab === 'links'}
                  onPress={() => setActiveTab('links')}
                />
                <ChoiceChip
                  accessibilityRole="tab"
                  label={t('meetings.admin.tabSettings')}
                  selected={activeTab === 'settings'}
                  onPress={() => { setActiveTab('settings'); setSettingsFeedback(null); }}
                />
                <ChoiceChip
                  accessibilityRole="tab"
                  label={t('meetings.admin.tabTemplates')}
                  selected={activeTab === 'templates'}
                  onPress={() => { setActiveTab('templates'); setTemplatesFeedback(null); }}
                />
              </View>

              {activeTab === 'glossary' && (
                <View
                  style={[
                    styles.card,
                    { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
                  ]}
                >
                  <SectionHeading>{t('meetings.admin.glossary.title')}</SectionHeading>
                  <Body tone="muted">{t('meetings.admin.glossary.subtitle')}</Body>

                  <View accessibilityLiveRegion="polite">
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.admin.glossary.privacyNotice')}</Body>
                    </Banner>
                  </View>

                  {glossaryQuery.data ? (
                    <View style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                        {t('meetings.admin.glossary.capacity', {
                          count: String(terms.length),
                          max: String(GLOSSARY_TERMS_MAX),
                        })}
                      </Text>
                      <View
                        accessibilityRole="progressbar"
                        accessibilityLabel={t('meetings.admin.glossary.capacity', {
                          count: String(terms.length),
                          max: String(GLOSSARY_TERMS_MAX),
                        })}
                        accessibilityValue={{
                          min: 0,
                          max: GLOSSARY_TERMS_MAX,
                          now: capacityNow,
                        }}
                        style={{
                          height: 8,
                          borderRadius: 4,
                          backgroundColor: palette.border,
                          overflow: 'hidden',
                        }}
                      >
                        <View
                          style={{
                            height: 8,
                            width: capacityWidthPct,
                            borderRadius: 4,
                            backgroundColor: capacityToneColor,
                          }}
                        />
                      </View>
                    </View>
                  ) : null}

                  {terms.length >= GLOSSARY_TERMS_MAX ? (
                    <View accessibilityLiveRegion="polite">
                      <Banner tone="warn">
                        <Body tone="warning">
                          {t('meetings.admin.glossary.limitReached', {
                            max: String(GLOSSARY_TERMS_MAX),
                          })}
                        </Body>
                      </Banner>
                    </View>
                  ) : (
                    <View style={{ gap: 8 }}>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                        {t('meetings.admin.glossary.addLabel')}
                      </Text>
                      <TextInput
                        value={newTermText}
                        onChangeText={(val) => {
                          setNewTermText(val);
                          setGlossaryFeedback(null);
                        }}
                        editable={!isReadOnly && !addingTerm}
                        maxLength={GLOSSARY_TERM_MAX * 2}
                        placeholder={t('meetings.admin.glossary.addPlaceholder')}
                        placeholderTextColor={palette.muted}
                        accessibilityLabel={t('meetings.admin.glossary.addLabel')}
                        style={[
                          styles.input,
                          {
                            borderColor:
                              newTermValidation && !newTermValidation.ok
                                ? palette.danger
                                : palette.border,
                            color: palette.text,
                            backgroundColor: palette.background,
                          },
                        ]}
                      />
                      {newTermValidation && !newTermValidation.ok ? (
                        <Text
                          accessibilityRole="alert"
                          accessibilityLiveRegion="polite"
                          style={[styles.meta, { color: palette.danger }]}
                        >
                          {glossaryProblemMessage(newTermValidation.problem)}
                        </Text>
                      ) : null}
                      <View style={{ alignSelf: 'flex-start' }}>
                        <PrimaryButton
                          label={
                            addingTerm
                              ? t('meetings.admin.glossary.adding')
                              : t('meetings.admin.glossary.addButton')
                          }
                          busy={addingTerm}
                          disabled={
                            isReadOnly ||
                            addingTerm ||
                            newTermText.trim().length === 0 ||
                            Boolean(newTermValidation && !newTermValidation.ok)
                          }
                          onPress={() => void handleAddTerm()}
                        />
                      </View>
                    </View>
                  )}

                  {glossaryFeedback ? (
                    <View
                      accessibilityLiveRegion="polite"
                      {...(glossaryFeedback.tone === 'danger'
                        ? { accessibilityRole: 'alert' as const }
                        : {})}
                    >
                      <Banner tone={glossaryFeedback.tone === 'danger' ? 'danger' : 'info'}>
                        <Body tone={glossaryFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                          {glossaryFeedback.text}
                        </Body>
                      </Banner>
                    </View>
                  ) : null}

                  {terms.length > 0 ? (
                    <TextInput
                      value={glossarySearch}
                      onChangeText={setGlossarySearch}
                      placeholder={t('meetings.admin.glossary.searchPlaceholder')}
                      placeholderTextColor={palette.muted}
                      accessibilityLabel={t('meetings.admin.glossary.searchPlaceholder')}
                      autoCorrect={false}
                      style={[
                        styles.input,
                        {
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.background,
                        },
                      ]}
                    />
                  ) : null}

                  {glossaryQuery.isPending && !isReadOnly ? (
                    <View
                      accessibilityLiveRegion="polite"
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
                    >
                      <ActivityIndicator
                        accessibilityLabel={t('meetings.admin.glossary.loading')}
                      />
                      <Body tone="muted">{t('meetings.admin.glossary.loading')}</Body>
                    </View>
                  ) : glossaryQuery.isError && !isStaleQueryError(glossaryQuery.error) ? (
                    <View style={{ gap: 8 }}>
                      <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                        <Banner tone="danger">
                          <Body tone="danger">
                            {t(safeMeetingErrorKey(glossaryQuery.error.reason ?? 'refused'))}
                          </Body>
                        </Banner>
                      </View>
                      <View style={{ alignSelf: 'flex-start' }}>
                        <SecondaryButton
                          label={t('meetings.prep.retry')}
                          disabled={isReadOnly}
                          onPress={() => void glossaryQuery.refetch()}
                        />
                      </View>
                    </View>
                  ) : isStaleQueryError(glossaryQuery.error) && !glossaryQuery.data ? (
                    <View style={{ alignSelf: 'flex-start' }}>
                      <SecondaryButton
                        label={t('meetings.prep.retry')}
                        disabled={isReadOnly}
                        onPress={() => void glossaryQuery.refetch()}
                      />
                    </View>
                  ) : terms.length === 0 ? (
                    <Body tone="muted">{t('meetings.admin.glossary.empty')}</Body>
                  ) : filteredTerms.length === 0 ? (
                    <Body tone="muted">
                      {t('meetings.admin.glossary.emptySearch', {
                        query: sanitizeAdminDisplayText(glossarySearch),
                      })}
                    </Body>
                  ) : (
                    <View style={{ gap: 8 }}>
                      {filteredTerms.map((entry) => {
                        const safeTerm = sanitizeAdminDisplayText(entry.term) || '-';
                        const isEditing = editingTermId === entry.id;
                        const isSavingThis = savingEditId === entry.id;
                        const isConfirmingRemove = confirmRemoveTermId === entry.id;
                        const isRemovingThis = removingTermId === entry.id;

                        return (
                          <View
                            key={entry.id}
                            style={{
                              borderWidth: 1,
                              borderColor: palette.border,
                              borderRadius: 10,
                              padding: 10,
                              backgroundColor: palette.background,
                              gap: 8,
                            }}
                          >
                            {isEditing ? (
                              <View style={{ gap: 8 }}>
                                <TextInput
                                  value={editingTermText}
                                  onChangeText={setEditingTermText}
                                  editable={!isReadOnly && !isSavingThis}
                                  maxLength={GLOSSARY_TERM_MAX * 2}
                                  accessibilityLabel={safeTerm}
                                  style={[
                                    styles.input,
                                    {
                                      borderColor:
                                        editTermValidation && !editTermValidation.ok
                                          ? palette.danger
                                          : palette.border,
                                      color: palette.text,
                                      backgroundColor: palette.surface,
                                    },
                                  ]}
                                />
                                {editTermValidation && !editTermValidation.ok ? (
                                  <Text
                                    accessibilityRole="alert"
                                    accessibilityLiveRegion="polite"
                                    style={[styles.meta, { color: palette.danger }]}
                                  >
                                    {glossaryProblemMessage(editTermValidation.problem)}
                                  </Text>
                                ) : null}
                                <View style={styles.actionsRow}>
                                  <PrimaryButton
                                    label={
                                      isSavingThis
                                        ? t('meetings.admin.glossary.saving')
                                        : t('meetings.admin.glossary.save')
                                    }
                                    busy={isSavingThis}
                                    disabled={
                                      isReadOnly ||
                                      isSavingThis ||
                                      Boolean(editTermValidation && !editTermValidation.ok)
                                    }
                                    onPress={() => void handleSaveEditTerm(entry.id)}
                                  />
                                  <SecondaryButton
                                    label={t('meetings.admin.glossary.cancel')}
                                    disabled={isSavingThis}
                                    onPress={() => {
                                      setEditingTermId(null);
                                      setEditingTermText('');
                                    }}
                                  />
                                </View>
                              </View>
                            ) : (
                              <View style={{ gap: 8 }}>
                                <Text style={[styles.cardTitle, { color: palette.text }]}>
                                  {safeTerm}
                                </Text>
                                {isConfirmingRemove ? (
                                  <View style={{ gap: 8 }}>
                                    <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                                      <Banner tone="danger">
                                        <Body tone="danger">
                                          {t('meetings.admin.glossary.removeConfirmText', {
                                            term: safeTerm,
                                          })}
                                        </Body>
                                      </Banner>
                                    </View>
                                    <View style={styles.actionsRow}>
                                      <DangerButton
                                        label={
                                          isRemovingThis
                                            ? t('meetings.admin.glossary.removing')
                                            : t('meetings.admin.glossary.removeConfirmButton')
                                        }
                                        busy={isRemovingThis}
                                        disabled={isReadOnly || isRemovingThis}
                                        onPress={() => void handleConfirmRemoveTerm(entry.id)}
                                      />
                                      <SecondaryButton
                                        label={t('meetings.admin.glossary.cancel')}
                                        disabled={isRemovingThis}
                                        onPress={() => setConfirmRemoveTermId(null)}
                                      />
                                    </View>
                                  </View>
                                ) : (
                                  <View style={styles.actionsRow}>
                                    <SecondaryButton
                                      label={t('meetings.admin.glossary.edit')}
                                      disabled={
                                        isReadOnly ||
                                        savingEditId !== null ||
                                        removingTermId !== null
                                      }
                                      onPress={() => handleStartEditTerm(entry)}
                                    />
                                    <SecondaryButton
                                      label={t('meetings.admin.glossary.remove')}
                                      disabled={
                                        isReadOnly ||
                                        savingEditId !== null ||
                                        removingTermId !== null
                                      }
                                      onPress={() => {
                                        setEditingTermId(null);
                                        setConfirmRemoveTermId(entry.id);
                                      }}
                                    />
                                  </View>
                                )}
                              </View>
                            )}
                          </View>
                        );
                      })}
                    </View>
                  )}
                </View>
              )}
              {activeTab === 'links' && (
                <View
                  style={[
                    styles.card,
                    { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
                  ]}
                >
                  <View style={styles.row}>
                    <SectionHeading>{t('meetings.admin.links.title')}</SectionHeading>
                    {!isReadOnly ? (
                      <SecondaryButton
                        label={t('meetings.admin.links.refresh')}
                        busy={orgLinksQuery.isFetching && !orgLinksQuery.isPending}
                        onPress={() => void orgLinksQuery.refetch()}
                      />
                    ) : null}
                  </View>
                  <Body tone="muted">{t('meetings.admin.links.subtitle')}</Body>

                  {orgLinksQuery.isPending && !isReadOnly ? (
                    <View
                      accessibilityLiveRegion="polite"
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
                    >
                      <ActivityIndicator accessibilityLabel={t('meetings.admin.links.loading')} />
                      <Body tone="muted">{t('meetings.admin.links.loading')}</Body>
                    </View>
                  ) : orgLinksQuery.isError && !isStaleQueryError(orgLinksQuery.error) ? (
                    <View style={{ gap: 8 }}>
                      <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                        <Banner tone="danger">
                          <Body tone="danger">
                            {t(safeMeetingErrorKey(orgLinksQuery.error.reason ?? 'refused'))}
                          </Body>
                        </Banner>
                      </View>
                      <View style={{ alignSelf: 'flex-start' }}>
                        <SecondaryButton
                          label={t('meetings.prep.retry')}
                          disabled={isReadOnly}
                          onPress={() => void orgLinksQuery.refetch()}
                        />
                      </View>
                    </View>
                  ) : linksData ? (
                    <View style={{ gap: 10 }}>
                      <View
                        style={{
                          borderWidth: 1,
                          borderColor: palette.border,
                          borderRadius: 10,
                          padding: 10,
                          backgroundColor: palette.background,
                          gap: 8,
                        }}
                      >
                        <View style={styles.row}>
                          <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                            {t('meetings.admin.links.switchLabel')}
                          </Text>
                          <Badge
                            label={
                              linksData.enabled
                                ? t('meetings.admin.links.stateOn')
                                : t('meetings.admin.links.stateOff')
                            }
                            tone={linksData.enabled ? 'success' : 'warn'}
                          />
                        </View>

                        {confirmSwitchTarget !== null ? (
                          <View style={{ gap: 8 }}>
                            <View
                              accessibilityLiveRegion="polite"
                              {...(!confirmSwitchTarget
                                ? { accessibilityRole: 'alert' as const }
                                : {})}
                            >
                              <Banner tone={confirmSwitchTarget ? 'info' : 'warn'}>
                                <Body tone={confirmSwitchTarget ? 'normal' : 'warning'}>
                                  {confirmSwitchTarget
                                    ? t('meetings.admin.links.confirmTurnOn')
                                    : t('meetings.admin.links.confirmTurnOff')}
                                </Body>
                              </Banner>
                            </View>
                            <View style={styles.actionsRow}>
                              {confirmSwitchTarget ? (
                                <PrimaryButton
                                  label={
                                    savingSwitch
                                      ? t('meetings.admin.links.switchSaving')
                                      : t('meetings.admin.links.confirmSwitchButton')
                                  }
                                  busy={savingSwitch}
                                  disabled={isReadOnly || savingSwitch}
                                  onPress={() => void handleConfirmSwitchToggle(true)}
                                />
                              ) : (
                                <DangerButton
                                  label={
                                    savingSwitch
                                      ? t('meetings.admin.links.switchSaving')
                                      : t('meetings.admin.links.confirmSwitchButton')
                                  }
                                  busy={savingSwitch}
                                  disabled={isReadOnly || savingSwitch}
                                  onPress={() => void handleConfirmSwitchToggle(false)}
                                />
                              )}
                              <SecondaryButton
                                label={t('meetings.admin.glossary.cancel')}
                                disabled={savingSwitch}
                                onPress={() => setConfirmSwitchTarget(null)}
                              />
                            </View>
                          </View>
                        ) : (
                          <View style={{ alignSelf: 'flex-start' }}>
                            <SecondaryButton
                              label={
                                linksData.enabled
                                  ? t('meetings.admin.links.turnOff')
                                  : t('meetings.admin.links.turnOn')
                              }
                              disabled={isReadOnly || savingSwitch}
                              onPress={() => setConfirmSwitchTarget(!linksData.enabled)}
                            />
                          </View>
                        )}
                      </View>

                      {linksFeedback ? (
                        <View
                          accessibilityLiveRegion="polite"
                          {...(linksFeedback.tone === 'danger'
                            ? { accessibilityRole: 'alert' as const }
                            : {})}
                        >
                          <Banner tone={linksFeedback.tone === 'danger' ? 'danger' : 'info'}>
                            <Body tone={linksFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                              {linksFeedback.text}
                            </Body>
                          </Banner>
                        </View>
                      ) : null}

                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('meetings.admin.links.summary', {
                          total: String(linksSummary.total),
                          readable: String(linksSummary.readable),
                          privateCount: String(linksSummary.privateCount),
                        })}
                      </Text>

                      {linksSummary.readable > 0 && linksSummary.privateCount > 0 ? (
                        <View style={styles.actionsRow}>
                          <ChoiceChip
                            label={t('meetings.admin.links.filterAll', {
                              count: String(linksSummary.total),
                            })}
                            selected={linkFilter === 'all'}
                            onPress={() => setLinkFilter('all')}
                          />
                          <ChoiceChip
                            label={t('meetings.admin.links.filterReadable', {
                              count: String(linksSummary.readable),
                            })}
                            selected={linkFilter === 'readable'}
                            onPress={() => setLinkFilter('readable')}
                          />
                          <ChoiceChip
                            label={t('meetings.admin.links.filterPrivate', {
                              count: String(linksSummary.privateCount),
                            })}
                            selected={linkFilter === 'private'}
                            onPress={() => setLinkFilter('private')}
                          />
                        </View>
                      ) : null}

                      {orgLinks.length === 0 ? (
                        <Body tone="muted">{t('meetings.admin.links.empty')}</Body>
                      ) : filteredLinks.length === 0 ? (
                        <Body tone="muted">{t('meetings.admin.links.emptyFilter')}</Body>
                      ) : (
                        <View style={{ gap: 8 }}>
                          {filteredLinks.map((item) => {
                            const safeMeetingTitle =
                              item.canOpenMeeting && item.meetingTitle !== null
                                ? sanitizeAdminDisplayText(item.meetingTitle)
                                : '';
                            const canReadTitle = item.canOpenMeeting && safeMeetingTitle.length > 0;
                            const isConfirmingRevoke = confirmRevokeLinkId === item.id;
                            const isRevokingThis = revokingLinkId === item.id;
                            const metaParts: string[] = [];
                            const safeCreatedByName = item.createdByName
                              ? sanitizeAdminDisplayText(item.createdByName)
                              : '';
                            if (safeCreatedByName) {
                              metaParts.push(
                                t('meetings.admin.links.createdBy', { name: safeCreatedByName }),
                              );
                            }
                            if (item.canOpenMeeting && item.views !== null) {
                              metaParts.push(
                                t('meetings.admin.links.views', { count: String(item.views) }),
                              );
                            }
                            metaParts.push(
                              t('meetings.admin.links.createdAt', {
                                at: formatAdminDateTime(item.createdAt, locale),
                              }),
                            );
                            metaParts.push(
                              t('meetings.admin.links.expiresAt', {
                                at: formatAdminDateTime(item.expiresAt, locale),
                              }),
                            );
                            if (item.canOpenMeeting && item.views !== null) {
                              metaParts.push(
                                item.firstViewedAt
                                  ? t('meetings.admin.links.firstViewedAt', {
                                      at: formatAdminDateTime(item.firstViewedAt, locale),
                                    })
                                  : t('meetings.admin.links.neverViewed'),
                              );
                            }

                            return (
                              <View
                                key={item.id}
                                style={{
                                  borderWidth: 1,
                                  borderColor: palette.border,
                                  borderRadius: 10,
                                  padding: 10,
                                  backgroundColor: palette.background,
                                  gap: 6,
                                }}
                              >
                                {canReadTitle ? (
                                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                                    {safeMeetingTitle}
                                  </Text>
                                ) : (
                                  <Text
                                    style={[
                                      styles.body,
                                      { color: palette.muted, fontStyle: 'italic' },
                                    ]}
                                  >
                                    {t('meetings.admin.links.privateMeeting')}
                                  </Text>
                                )}
                                <Text style={[styles.meta, { color: palette.muted }]}>
                                  {metaParts.join(' · ')}
                                </Text>

                                {isConfirmingRevoke ? (
                                  <View style={{ gap: 8 }}>
                                    <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                                      <Banner tone="danger">
                                        <Body tone="danger">
                                          {t('meetings.admin.links.revokeConfirmText')}
                                        </Body>
                                      </Banner>
                                    </View>
                                    <View style={styles.actionsRow}>
                                      <DangerButton
                                        label={
                                          isRevokingThis
                                            ? t('meetings.admin.links.revoking')
                                            : t('meetings.admin.links.revokeConfirmButton')
                                        }
                                        busy={isRevokingThis}
                                        disabled={isReadOnly || isRevokingThis}
                                        onPress={() =>
                                          void handleConfirmRevokeLink(item.meetingId, item.id)
                                        }
                                      />
                                      <SecondaryButton
                                        label={t('meetings.admin.glossary.cancel')}
                                        disabled={isRevokingThis}
                                        onPress={() => setConfirmRevokeLinkId(null)}
                                      />
                                    </View>
                                  </View>
                                ) : (
                                  <View style={styles.actionsRow}>
                                    {canReadTitle ? (
                                      <SecondaryButton
                                        label={t('meetings.admin.links.openMeeting')}
                                        disabled={revokingLinkId !== null}
                                        onPress={() => {
                                          onClose();
                                          onOpenMeeting(item.meetingId);
                                        }}
                                      />
                                    ) : null}
                                    <SecondaryButton
                                      label={t('meetings.admin.links.revoke')}
                                      disabled={isReadOnly || revokingLinkId !== null}
                                      onPress={() => setConfirmRevokeLinkId(item.id)}
                                    />
                                  </View>
                                )}
                              </View>
                            );
                          })}
                        </View>
                      )}
                    </View>
                  ) : null}
                </View>
              )}
              {visible && activeTab === 'settings' && (
                <MeetingsOrgSettingsTab
                  feedback={settingsFeedback}
                  query={orgSettingsQuery}
                  isReadOnly={isReadOnly}
                  onSaveSettings={async (input): Promise<boolean> => {
                    if (
                      !mountedRef.current ||
                      !canManage ||
                      !hasValidTenantIds ||
                      isReadOnly ||
                      adminForbidden ||
                      retentionSavingRef.current
                    ) {
                      return false;
                    }
                    const activeScope = scopeRef.current;
                    const startEpoch = meetingsCache.epoch();
                    if (!isSameOnlineTenantEpoch(startEpoch)) {
                      return false;
                    }
                    retentionSavingRef.current = true;
                    setSettingsFeedback(null);
                    const seq = ++retentionSaveSeqRef.current;
                    try {
                      const res = await setOrgSettings(
                        {
                          client,
                          isOffline: isReadOnly,
                          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, {
                            isSeqCurrent: () => retentionSaveSeqRef.current === seq,
                          }),
                        },
                        { role, settings: input },
                      );
                      if (
                        scopeRef.current !== activeScope ||
                        !mountedRef.current ||
                        !isSameOnlineTenantEpoch(startEpoch) ||
                        retentionSaveSeqRef.current !== seq
                      ) {
                        return false;
                      }

                      if (!res.ok) {
                        if (handleAdminOutcomeFailure(res)) return false;
                        setSettingsFeedback({
                          tone: 'danger',
                          text: t(safeMeetingErrorKey(res.reason)),
                        });
                        return false;
                      }
                      setSettingsFeedback(null);
                      qc.setQueryData<{
                        settings: MeetingSettings;
                        consentPolicy: MeetingConsentPolicyState;
                        minutesEsign: MeetingMinutesEsignState;
                      }>(orgSettingsQueryKey, (prev) =>
                        prev ? { ...prev, settings: res.value } : prev,
                      );
                      void qc.invalidateQueries({ queryKey: orgSettingsQueryKey, exact: true });
                      return true;
                    } finally {
                      if (scopeRef.current === activeScope && retentionSaveSeqRef.current === seq) {
                        retentionSavingRef.current = false;
                      }
                    }
                  }}
                  onSaveConsent={async (policy): Promise<boolean> => {
                    if (
                      !mountedRef.current ||
                      !canManage ||
                      !hasValidTenantIds ||
                      isReadOnly ||
                      adminForbidden ||
                      consentSavingRef.current
                    ) {
                      return false;
                    }
                    const activeScope = scopeRef.current;
                    const startEpoch = meetingsCache.epoch();
                    if (!isSameOnlineTenantEpoch(startEpoch)) {
                      return false;
                    }
                    consentSavingRef.current = true;
                    setSettingsFeedback(null);
                    const seq = ++consentSaveSeqRef.current;
                    try {
                      const res = await setOrgConsentPolicy(
                        {
                          client,
                          isOffline: isReadOnly,
                          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, {
                            isSeqCurrent: () => consentSaveSeqRef.current === seq,
                          }),
                        },
                        { role, policy },
                      );
                      if (
                        scopeRef.current !== activeScope ||
                        !mountedRef.current ||
                        !isSameOnlineTenantEpoch(startEpoch) ||
                        consentSaveSeqRef.current !== seq
                      ) {
                        return false;
                      }

                      if (!res.ok) {
                        if (handleAdminOutcomeFailure(res)) return false;
                        setSettingsFeedback({
                          tone: 'danger',
                          text: t(safeMeetingErrorKey(res.reason)),
                        });
                        return false;
                      }
                      setSettingsFeedback(null);
                      qc.setQueryData<{
                        settings: MeetingSettings;
                        consentPolicy: MeetingConsentPolicyState;
                        minutesEsign: MeetingMinutesEsignState;
                      }>(orgSettingsQueryKey, (prev) =>
                        prev
                          ? {
                              ...prev,
                              consentPolicy: {
                                policy: res.value.policy === 'strict' ? 'strict' : 'standard',
                              },
                            }
                          : prev,
                      );
                      void qc.invalidateQueries({
                        queryKey: ['meetings', 'consent-policy', serverUrl, orgSlug],
                      });
                      void qc.invalidateQueries({ queryKey: orgSettingsQueryKey, exact: true });
                      return true;
                    } finally {
                      if (scopeRef.current === activeScope && consentSaveSeqRef.current === seq) {
                        consentSavingRef.current = false;
                      }
                    }
                  }}
                  onSaveEsign={async (enabled): Promise<boolean> => {
                    if (
                      !mountedRef.current ||
                      !canManage ||
                      !hasValidTenantIds ||
                      isReadOnly ||
                      adminForbidden ||
                      esignSavingRef.current
                    ) {
                      return false;
                    }
                    const activeScope = scopeRef.current;
                    const startEpoch = meetingsCache.epoch();
                    if (!isSameOnlineTenantEpoch(startEpoch)) {
                      return false;
                    }
                    esignSavingRef.current = true;
                    setSettingsFeedback(null);
                    const seq = ++esignSaveSeqRef.current;
                    try {
                      const res = await setOrgMinutesEsign(
                        {
                          client,
                          isOffline: isReadOnly,
                          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, {
                            isSeqCurrent: () => esignSaveSeqRef.current === seq,
                          }),
                        },
                        { role, enabled },
                      );
                      if (
                        scopeRef.current !== activeScope ||
                        !mountedRef.current ||
                        !isSameOnlineTenantEpoch(startEpoch) ||
                        esignSaveSeqRef.current !== seq
                      ) {
                        return false;
                      }

                      if (!res.ok) {
                        if (handleAdminOutcomeFailure(res)) return false;
                        setSettingsFeedback({
                          tone: 'danger',
                          text: t(safeMeetingErrorKey(res.reason)),
                        });
                        return false;
                      }
                      setSettingsFeedback(null);
                      qc.setQueryData<{
                        settings: MeetingSettings;
                        consentPolicy: MeetingConsentPolicyState;
                        minutesEsign: MeetingMinutesEsignState;
                      }>(orgSettingsQueryKey, (prev) =>
                        prev ? { ...prev, minutesEsign: { enabled: res.value.enabled } } : prev,
                      );
                      void qc.invalidateQueries({
                        queryKey: ['meetings', 'minutes-esign', serverUrl, orgSlug],
                      });
                      void qc.invalidateQueries({ queryKey: orgSettingsQueryKey, exact: true });
                      return true;
                    } finally {
                      if (scopeRef.current === activeScope && esignSaveSeqRef.current === seq) {
                        esignSavingRef.current = false;
                      }
                    }
                  }}
                />
              )}

              {visible && activeTab === 'templates' && (
                <MeetingsOrgTemplatesTab
                  feedback={templatesFeedback}
                  query={adminTemplatesQuery}
                  isReadOnly={isReadOnly}
                  onCreate={async (input) => {
                    if (
                      !mountedRef.current ||
                      !canManage ||
                      !hasValidTenantIds ||
                      isReadOnly ||
                      adminForbidden ||
                      templatesSavingRef.current
                    ) {
                      return false;
                    }
                    const activeScope = scopeRef.current;
                    const startEpoch = meetingsCache.epoch();
                    if (!isSameOnlineTenantEpoch(startEpoch)) {
                      return false;
                    }
                    templatesSavingRef.current = true;
                    setTemplatesFeedback(null);
                    const seq = ++templatesSaveSeqRef.current;
                    try {
                      const res = await createOrgTemplate(
                        {
                          client,
                          isOffline: isReadOnly,
                          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, {
                            isSeqCurrent: () => templatesSaveSeqRef.current === seq,
                          }),
                        },
                        { role, ...input },
                      );
                      if (
                        scopeRef.current !== activeScope ||
                        !mountedRef.current ||
                        !isSameOnlineTenantEpoch(startEpoch) ||
                        templatesSaveSeqRef.current !== seq
                      ) {
                        return false;
                      }

                      if (!res.ok) {
                        if (handleAdminOutcomeFailure(res)) return false;
                        setTemplatesFeedback({
                          tone: 'danger',
                          text: t(safeMeetingErrorKey(res.reason)),
                        });
                        return false;
                      }
                      setTemplatesFeedback(null);
                      void qc.invalidateQueries({
                        queryKey: ['meetings', 'admin-templates', serverUrl, orgSlug],
                      });
                      void qc.invalidateQueries({
                        queryKey: ['meetings', 'org-templates', serverUrl, orgSlug],
                      });
                      return true;
                    } finally {
                      if (scopeRef.current === activeScope && templatesSaveSeqRef.current === seq) {
                        templatesSavingRef.current = false;
                      }
                    }
                  }}
                  onUpdate={async (id, input) => {
                    if (
                      !mountedRef.current ||
                      !canManage ||
                      !hasValidTenantIds ||
                      isReadOnly ||
                      adminForbidden ||
                      templatesSavingRef.current
                    ) {
                      return false;
                    }
                    const activeScope = scopeRef.current;
                    const startEpoch = meetingsCache.epoch();
                    if (!isSameOnlineTenantEpoch(startEpoch)) {
                      return false;
                    }
                    templatesSavingRef.current = true;
                    setTemplatesFeedback(null);
                    const seq = ++templatesSaveSeqRef.current;
                    try {
                      const res = await updateOrgTemplate(
                        {
                          client,
                          isOffline: isReadOnly,
                          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, {
                            isSeqCurrent: () => templatesSaveSeqRef.current === seq,
                          }),
                        },
                        { role, templateId: id, ...input },
                      );
                      if (
                        scopeRef.current !== activeScope ||
                        !mountedRef.current ||
                        !isSameOnlineTenantEpoch(startEpoch) ||
                        templatesSaveSeqRef.current !== seq
                      ) {
                        return false;
                      }

                      if (!res.ok) {
                        if (handleAdminOutcomeFailure(res)) return false;
                        setTemplatesFeedback({
                          tone: 'danger',
                          text: t(safeMeetingErrorKey(res.reason)),
                        });
                        return false;
                      }
                      setTemplatesFeedback(null);
                      void qc.invalidateQueries({
                        queryKey: ['meetings', 'admin-templates', serverUrl, orgSlug],
                      });
                      void qc.invalidateQueries({
                        queryKey: ['meetings', 'org-templates', serverUrl, orgSlug],
                      });
                      return true;
                    } finally {
                      if (scopeRef.current === activeScope && templatesSaveSeqRef.current === seq) {
                        templatesSavingRef.current = false;
                      }
                    }
                  }}
                  onArchive={async (id) => {
                    if (
                      !mountedRef.current ||
                      !canManage ||
                      !hasValidTenantIds ||
                      isReadOnly ||
                      adminForbidden ||
                      templatesSavingRef.current
                    ) {
                      return false;
                    }
                    const activeScope = scopeRef.current;
                    const startEpoch = meetingsCache.epoch();
                    if (!isSameOnlineTenantEpoch(startEpoch)) {
                      return false;
                    }
                    templatesSavingRef.current = true;
                    setTemplatesFeedback(null);
                    const seq = ++templatesSaveSeqRef.current;
                    try {
                      const res = await archiveOrgTemplate(
                        {
                          client,
                          isOffline: isReadOnly,
                          onKernelError: createFencedKernelErrorHandler(activeScope, startEpoch, {
                            isSeqCurrent: () => templatesSaveSeqRef.current === seq,
                          }),
                        },
                        { role, templateId: id },
                      );
                      if (
                        scopeRef.current !== activeScope ||
                        !mountedRef.current ||
                        !isSameOnlineTenantEpoch(startEpoch) ||
                        templatesSaveSeqRef.current !== seq
                      ) {
                        return false;
                      }

                      if (!res.ok) {
                        if (handleAdminOutcomeFailure(res)) return false;
                        setTemplatesFeedback({
                          tone: 'danger',
                          text: t(safeMeetingErrorKey(res.reason)),
                        });
                        return false;
                      }
                      setTemplatesFeedback(null);
                      void qc.invalidateQueries({
                        queryKey: ['meetings', 'admin-templates', serverUrl, orgSlug],
                      });
                      void qc.invalidateQueries({
                        queryKey: ['meetings', 'org-templates', serverUrl, orgSlug],
                      });
                      return true;
                    } finally {
                      if (scopeRef.current === activeScope && templatesSaveSeqRef.current === seq) {
                        templatesSavingRef.current = false;
                      }
                    }
                  }}
                />
              )}
            </>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}
