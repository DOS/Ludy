// SPDX-License-Identifier: AGPL-3.0-only
// Staff-accessible Mobile HR People & Docs view (issue #9620):
// 4 sections (Danh ba, Vang mat, Noi quy, Tai san) with salary-safe directory rendering,
// <=93-day Who's Out calendar, 1-tap policy & asset acknowledgements, and graceful unlinked handling.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  FlatList,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { MessageKey } from '../../i18n.ts';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { DEFAULT_HR_LOCALIZATION_PACK, type HrLocalizationPack } from './currency.ts';
import { HrTeamLeaveCalendarCard } from './HrTeamLeaveCalendarCard.tsx';
import { projectSalaryFreeStaffMilestones } from './job-pay-change-model.ts';
import {
  canAccessHrSelfService,
  formatDecimalString,
  vietnamTodayDate,
  type HrSelfProfile,
} from './model.ts';
import {
  loadHrSelfAssets,
  loadHrSelfPolicies,
  loadHrTeamAbsences,
  loadHrTeamDirectory,
  submitHrSelfAssetAcknowledge,
  submitHrSelfPolicyAcknowledge,
} from './people-docs-actions.ts';
import {
  absenceSourceMessageKey,
  assetStatusBadgeTone,
  assetStatusMessageKey,
  buildAbsenceWindow,
  buildSafeDirectoryCards,
  canAccessSelfDocsData,
  canAccessTeamPeopleData,
  canAcknowledgeAsset,
  cleanDirectorySearch,
  extractDirectoryDepartments,
  HR_ABSENCE_WINDOW_PRESETS,
  HR_ASSET_ACK_NOTE_MAX,
  HR_DIRECTORY_SEARCH_MAX,
  HR_PEOPLE_DOCS_SECTIONS,
  HR_POLICY_FILTERS,
  HR_SELF_POLICY_LIST_LIMIT,
  hrAbsencesQueryKey,
  hrAssetsQueryKey,
  hrDirectoryQueryKey,
  hrPoliciesQueryKey,
  peopleDocsFailureMessageKey,
  policyStatusMessageKey,
  resolveDefaultPeopleDocsSection,
  summarizeAssets,
  summarizePolicies,
  tenureBucketMessageKey,
  type AbsenceWindowPresetDays,
  type DirectoryDepartmentChoice,
  type HrSelfAssetItem,
  type HrSelfAssetsListResult,
  type HrSelfPolicyItem,
  type HrSelfPolicyListResult,
  type HrTeamAbsenceItem,
  type HrTeamAbsencesResult,
  type HrTeamDirectoryResult,
  type PeopleDocsFailureReason,
  type PeopleDocsSection,
  type PolicyFilter,
  type SafeDirectoryCardModel,
} from './people-docs-model.ts';

export interface HrPeopleDocsViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  localizationPack?: HrLocalizationPack;
  employeeLinked: boolean;
  employeeStatus: HrSelfProfile['status'] | null;
  managesDepartmentCount: number;
  selfHireDate?: string | null;
  selfEndedOn?: string | null;
  selfJobTitle?: string | null;
  selfDepartmentName?: string | null;
  selfDepartmentManagerName?: string | null;
  selfLegalEntityName?: string | null;
  initialEmployeeId?: string | null;
  onInitialEmployeeConsumed?: () => void;
  isActiveTab: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth' | 'not-linked') => void;
}

const SECTION_LABEL_KEYS: Record<PeopleDocsSection, MessageKey> = {
  directory: 'hr.peopleDocs.sections.directory',
  absences: 'hr.peopleDocs.sections.absences',
  policies: 'hr.peopleDocs.sections.policies',
  assets: 'hr.peopleDocs.sections.assets',
};

const POLICY_FILTER_LABEL_KEYS: Record<PolicyFilter, MessageKey> = {
  all: 'hr.peopleDocs.policies.filterAll',
  pending: 'hr.peopleDocs.policies.filterPending',
  acknowledged: 'hr.peopleDocs.policies.filterAcknowledged',
};

function RowSeparator() {
  return <View style={{ height: 10 }} />;
}

const DirectoryCardRow = memo(function DirectoryCardRow(props: { item: SafeDirectoryCardModel }) {
  const { item } = props;
  const palette = usePalette();
  const roleLine = [
    item.jobTitle ?? t('hr.peopleDocs.directory.noJobTitle'),
    item.departmentName ?? t('hr.peopleDocs.directory.noDepartment'),
  ].join(' · ');

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: item.highlighted ? palette.primary : palette.border,
          borderWidth: item.highlighted ? 2 : 1,
          backgroundColor: palette.surface,
          gap: 6,
        },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>{item.displayName}</Text>
        <View style={styles.actionsRow}>
          {item.highlighted ? (
            <Badge tone="info" label={t('hr.peopleDocs.directory.highlightedBadge')} />
          ) : null}
          {item.isManager ? (
            <Badge tone="success" label={t('hr.peopleDocs.directory.managerBadge')} />
          ) : null}
        </View>
      </View>

      <Text style={[styles.meta, { color: palette.muted }]}>{roleLine}</Text>

      {item.workEmail ? (
        <Text style={[styles.meta, { color: palette.text }]}>
          {t('hr.peopleDocs.directory.emailLabel', { email: item.workEmail })}
        </Text>
      ) : null}

      <View style={styles.actionsRow}>
        <Badge tone="info" label={t(tenureBucketMessageKey(item.tenureBucket))} />
      </View>
    </View>
  );
});

const AbsenceCardRow = memo(function AbsenceCardRow(props: {
  item: HrTeamAbsenceItem;
  locale: Locale;
}) {
  const { item, locale } = props;
  const palette = usePalette();
  const dateText =
    item.startOn === item.endOn
      ? formatDateShort(item.startOn, locale)
      : t('hr.peopleDocs.absences.dateRange', {
          start: formatDateShort(item.startOn, locale),
          end: formatDateShort(item.endOn, locale),
        });
  const daysText = t('hr.peopleDocs.absences.daysCount', {
    days: formatDecimalString(item.days, locale) || item.days,
  });

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
          {item.employeeName}
        </Text>
        <Badge
          tone={item.source === 'trip' ? 'info' : 'warn'}
          label={t(absenceSourceMessageKey(item.source))}
        />
      </View>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {item.departmentName
          ? `${item.departmentName} · ${dateText}`
          : dateText}
      </Text>

      <View style={styles.actionsRow}>
        <Badge tone="info" label={daysText} />
      </View>
    </View>
  );
});

interface PolicyCardRowProps {
  item: HrSelfPolicyItem;
  locale: Locale;
  expanded: boolean;
  busy: boolean;
  submittingThis: boolean;
  onToggleExpand: (id: string) => void;
  onAcknowledge: (item: HrSelfPolicyItem) => void;
}

const PolicyCardRow = memo(function PolicyCardRow(props: PolicyCardRowProps) {
  const { item, locale, expanded, busy, submittingThis, onToggleExpand, onAcknowledge } = props;
  const palette = usePalette();

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
          {item.policyTitle}
        </Text>
        <Badge
          tone={item.status === 'acknowledged' ? 'success' : 'warn'}
          label={t(policyStatusMessageKey(item.status))}
        />
      </View>

      <View style={styles.actionsRow}>
        <Badge
          tone="info"
          label={t('hr.peopleDocs.policies.versionBadge', { version: item.policyVersion })}
        />
      </View>

      {item.acknowledgedAt ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('hr.peopleDocs.policies.ackedAt', {
            time: formatDateTimeShort(item.acknowledgedAt, locale),
          })}
        </Text>
      ) : null}

      {item.noteAvailable && item.noteBody ? (
        <View style={{ gap: 8 }}>
          <SecondaryButton
            label={
              expanded
                ? t('hr.peopleDocs.policies.hideBody')
                : t('hr.peopleDocs.policies.readBody')
            }
            expanded={expanded}
            onPress={() => onToggleExpand(item.id)}
          />
          {expanded ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.background },
              ]}
            >
              <Body>{item.noteBody}</Body>
            </View>
          ) : null}
        </View>
      ) : (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('hr.peopleDocs.policies.bodyUnavailable')}
        </Text>
      )}

      {item.status === 'pending' ? (
        <PrimaryButton
          label={
            submittingThis
              ? t('hr.peopleDocs.policies.acking')
              : t('hr.peopleDocs.policies.ackBtn')
          }
          busy={submittingThis}
          disabled={busy}
          onPress={() => onAcknowledge(item)}
        />
      ) : null}
    </View>
  );
});

interface AssetCardRowProps {
  item: HrSelfAssetItem;
  locale: Locale;
  noteOpen: boolean;
  noteText: string;
  busy: boolean;
  submittingThis: boolean;
  onToggleNote: (assetId: string) => void;
  onChangeNote: (assetId: string, next: string) => void;
  onAcknowledge: (item: HrSelfAssetItem) => void;
}

const AssetCardRow = memo(function AssetCardRow(props: AssetCardRowProps) {
  const {
    item,
    locale,
    noteOpen,
    noteText,
    busy,
    submittingThis,
    onToggleNote,
    onChangeNote,
    onAcknowledge,
  } = props;
  const palette = usePalette();
  const canAck = canAcknowledgeAsset(item);

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: item.overdue ? palette.danger : palette.border,
          backgroundColor: palette.surface,
          gap: 8,
        },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
          {item.assetName}
        </Text>
        <Badge
          tone={assetStatusBadgeTone(item.status)}
          label={t(assetStatusMessageKey(item.status))}
        />
      </View>

      {item.overdue || item.acknowledgedByEmployeeAt ? (
        <View style={styles.actionsRow}>
          {item.overdue ? (
            <Badge tone="danger" label={t('hr.peopleDocs.assets.overdueBadge')} />
          ) : null}
          {item.acknowledgedByEmployeeAt ? (
            <Badge tone="success" label={t('hr.peopleDocs.assets.acknowledgedBadge')} />
          ) : null}
        </View>
      ) : null}

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('hr.peopleDocs.assets.codeSerial', { code: item.assetCode })}
      </Text>

      {item.serialNumber ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('hr.peopleDocs.assets.serialLabel', { serial: item.serialNumber })}
        </Text>
      ) : null}

      {item.conditionOnIssue ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('hr.peopleDocs.assets.conditionIssue', { condition: item.conditionOnIssue })}
        </Text>
      ) : null}

      {item.conditionOnReturn ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('hr.peopleDocs.assets.conditionReturn', { condition: item.conditionOnReturn })}
        </Text>
      ) : null}

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('hr.peopleDocs.assets.handedOverOn', {
          date: formatDateShort(item.handedOverOn, locale),
        })}
      </Text>

      {item.warrantyExpiresOn ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('hr.peopleDocs.assets.warrantyExpiresOn', {
            date: formatDateShort(item.warrantyExpiresOn, locale),
          })}
        </Text>
      ) : null}

      {item.returnDueOn ? (
        <Text style={[styles.meta, { color: item.overdue ? palette.danger : palette.muted }]}>
          {t('hr.peopleDocs.assets.returnDueOn', {
            date: formatDateShort(item.returnDueOn, locale),
          })}
        </Text>
      ) : null}

      {item.returnedOn ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('hr.peopleDocs.assets.returnedOn', {
            date: formatDateShort(item.returnedOn, locale),
          })}
        </Text>
      ) : null}

      {item.acknowledgedByEmployeeAt ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('hr.peopleDocs.assets.ackedAt', {
            time: formatDateTimeShort(item.acknowledgedByEmployeeAt, locale),
          })}
        </Text>
      ) : null}

      {item.acknowledgedNote ? (
        <Text style={[styles.meta, { color: palette.text }]}>
          {t('hr.peopleDocs.assets.ackedNote', { note: item.acknowledgedNote })}
        </Text>
      ) : null}

      {canAck ? (
        <View style={{ gap: 8 }}>
          <View style={styles.actionsRow}>
            <View style={{ flex: 1, minWidth: 160 }}>
              <PrimaryButton
                label={
                  submittingThis
                    ? t('hr.peopleDocs.assets.acking')
                    : t('hr.peopleDocs.assets.ackBtn')
                }
                busy={submittingThis}
                disabled={busy}
                onPress={() => onAcknowledge(item)}
              />
            </View>
            <SecondaryButton
              label={
                noteOpen
                  ? t('hr.peopleDocs.assets.hideNoteToggle')
                  : t('hr.peopleDocs.assets.addNoteToggle')
              }
              expanded={noteOpen}
              disabled={busy}
              onPress={() => onToggleNote(item.id)}
            />
          </View>

          {noteOpen ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.peopleDocs.assets.noteLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.peopleDocs.assets.noteLabel')}
                value={noteText}
                onChangeText={(next) => onChangeNote(item.id, next)}
                maxLength={HR_ASSET_ACK_NOTE_MAX}
                placeholder={t('hr.peopleDocs.assets.notePlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  {
                    borderColor: palette.border,
                    color: palette.text,
                    backgroundColor: palette.surface,
                  },
                ]}
              />
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

export function HrPeopleDocsView(props: HrPeopleDocsViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    employeeLinked,
    employeeStatus,
    managesDepartmentCount,
    selfHireDate = null,
    selfEndedOn = null,
    selfJobTitle = null,
    selfDepartmentName = null,
    selfDepartmentManagerName = null,
    selfLegalEntityName = null,
    initialEmployeeId = null,
    onInitialEmployeeConsumed,
    isActiveTab,
    isReadOnly,
    headerContent,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const isStaff = canAccessHrSelfService(role);
  const profileSummary = useMemo(
    () => ({
      linked: employeeLinked,
      status: employeeStatus,
      managesDepartmentCount,
    }),
    [employeeLinked, employeeStatus, managesDepartmentCount],
  );
  const canViewTeam = canAccessTeamPeopleData({ role, profile: profileSummary });
  const canViewSelfDocs = canAccessSelfDocsData({ role, profile: profileSummary });

  // Strictly salary-free job & org milestones derived solely from HrSelfProfile (zero pay figures).
  const staffMilestones = useMemo(
    () =>
      projectSalaryFreeStaffMilestones({
        linked: employeeLinked,
        status: employeeStatus,
        hireDate: selfHireDate,
        endedOn: selfEndedOn,
        jobTitle: selfJobTitle,
        departmentName: selfDepartmentName,
        departmentManagerName: selfDepartmentManagerName,
        legalEntityName: selfLegalEntityName,
      }),
    [
      employeeLinked,
      employeeStatus,
      selfHireDate,
      selfEndedOn,
      selfJobTitle,
      selfDepartmentName,
      selfDepartmentManagerName,
      selfLegalEntityName,
    ],
  );

  const defaultSection = resolveDefaultPeopleDocsSection({
    initialEmployeeId,
    canViewTeam,
    canViewSelfDocs,
  });
  const defaultSectionRef = useRef<PeopleDocsSection>(defaultSection);
  defaultSectionRef.current = defaultSection;

  const [section, setSection] = useState<PeopleDocsSection>(defaultSection);
  const [highlightedEmployeeId, setHighlightedEmployeeId] = useState<string | null>(
    initialEmployeeId?.trim() || null,
  );
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [directoryDepartmentId, setDirectoryDepartmentId] = useState('');
  const [absenceDepartmentId, setAbsenceDepartmentId] = useState('');
  const [knownDepartments, setKnownDepartments] = useState<DirectoryDepartmentChoice[]>([]);
  const [knownAbsenceDepartments, setKnownAbsenceDepartments] = useState<
    DirectoryDepartmentChoice[]
  >([]);
  const [absenceWindowDays, setAbsenceWindowDays] = useState<AbsenceWindowPresetDays>(14);
  const [policyFilter, setPolicyFilter] = useState<PolicyFilter>('all');
  const [expandedPolicyId, setExpandedPolicyId] = useState<string | null>(null);
  const [noteAssetId, setNoteAssetId] = useState<string | null>(null);
  const [assetNotes, setAssetNotes] = useState<Record<string, string>>({});
  const assetNotesRef = useRef<Record<string, string>>(assetNotes);

  useEffect(() => {
    assetNotesRef.current = assetNotes;
  }, [assetNotes]);

  const [submittingTarget, setSubmittingTarget] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  const isTenantScopeCurrent = useCallback((): boolean => {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (!userId || bound === null || bound === userId)
    );
  }, [serverUrl, orgSlug, userId]);

  const isScopeActive = useCallback(
    (expectedScope: string): boolean =>
      mountedRef.current && scopeRef.current === expectedScope && isTenantScopeCurrent(),
    [isTenantScopeCurrent],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    inFlightRef.current = false;
    setSection(defaultSectionRef.current);
    setHighlightedEmployeeId(null);
    setSearchInput('');
    setDebouncedSearch('');
    setDirectoryDepartmentId('');
    setAbsenceDepartmentId('');
    setKnownDepartments([]);
    setKnownAbsenceDepartments([]);
    setAbsenceWindowDays(14);
    setPolicyFilter('all');
    setExpandedPolicyId(null);
    setNoteAssetId(null);
    setAssetNotes({});
    setSubmittingTarget(null);
    setActionSuccess(null);
    setActionError(null);
    setNeedsMfaStepUp(false);
    setVerifyingMfa(false);
    setMfaFeedback(null);
  }, [serverUrl, orgSlug, userId]);

  useEffect(() => {
    const cleanId = initialEmployeeId?.trim() ?? '';
    if (!cleanId) return;
    if (canViewTeam) {
      setSection('directory');
      setHighlightedEmployeeId(cleanId);
      setSearchInput('');
      setDebouncedSearch('');
      setDirectoryDepartmentId('');
    }
    onInitialEmployeeConsumed?.();
  }, [initialEmployeeId, canViewTeam, onInitialEmployeeConsumed]);

  useEffect(() => {
    const trimmed = cleanDirectorySearch(searchInput) ?? '';
    if (trimmed === debouncedSearch) return;
    const handle = setTimeout(() => {
      if (mountedRef.current) setDebouncedSearch(trimmed);
    }, 250);
    return () => clearTimeout(handle);
  }, [searchInput, debouncedSearch]);

  const todayVn = vietnamTodayDate();
  const absenceWindow = useMemo(
    () => buildAbsenceWindow(todayVn, absenceWindowDays),
    [todayVn, absenceWindowDays],
  );

  const directoryQueryKey = useMemo(
    () =>
      hrDirectoryQueryKey(serverUrl, orgSlug, userId, directoryDepartmentId, debouncedSearch),
    [serverUrl, orgSlug, userId, directoryDepartmentId, debouncedSearch],
  );

  const directoryQuery = useQuery<
    HrTeamDirectoryResult,
    Error & { reason?: PeopleDocsFailureReason }
  >({
    queryKey: directoryQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrTeamDirectory(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          departmentId: directoryDepartmentId || undefined,
          search: debouncedSearch || undefined,
        },
      );
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          (outcome.reason === 'not-linked' && employeeLinked && role === 'member')
        ) {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && isStaff && canViewTeam && section === 'directory',
    retry: false,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (
      directoryQuery.status === 'success' &&
      directoryDepartmentId === '' &&
      debouncedSearch === ''
    ) {
      setKnownDepartments(extractDirectoryDepartments(directoryQuery.data.items));
    }
  }, [directoryQuery.status, directoryQuery.data, directoryDepartmentId, debouncedSearch]);

  const absencesQueryKey = useMemo(
    () =>
      hrAbsencesQueryKey(
        serverUrl,
        orgSlug,
        userId,
        absenceWindow.startOn,
        absenceWindow.endOn,
        absenceDepartmentId,
      ),
    [serverUrl, orgSlug, userId, absenceWindow.startOn, absenceWindow.endOn, absenceDepartmentId],
  );

  const absencesQuery = useQuery<
    HrTeamAbsencesResult,
    Error & { reason?: PeopleDocsFailureReason }
  >({
    queryKey: absencesQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrTeamAbsences(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          startOn: absenceWindow.startOn,
          endOn: absenceWindow.endOn,
          departmentId: absenceDepartmentId || undefined,
        },
      );
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          (outcome.reason === 'not-linked' && employeeLinked && role === 'member')
        ) {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && isStaff && canViewTeam && section === 'absences',
    retry: false,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (absencesQuery.status === 'success' && absenceDepartmentId === '') {
      setKnownAbsenceDepartments(extractDirectoryDepartments(absencesQuery.data.items));
    }
  }, [absencesQuery.status, absencesQuery.data, absenceDepartmentId]);

  const policiesQueryKey = useMemo(
    () => hrPoliciesQueryKey(serverUrl, orgSlug, userId, policyFilter),
    [serverUrl, orgSlug, userId, policyFilter],
  );

  const policiesQuery = useQuery<
    HrSelfPolicyListResult,
    Error & { reason?: PeopleDocsFailureReason }
  >({
    queryKey: policiesQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSelfPolicies(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { status: policyFilter },
      );
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          (outcome.reason === 'not-linked' && employeeLinked)
        ) {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && isStaff && canViewSelfDocs && section === 'policies',
    retry: false,
    staleTime: 30_000,
  });

  const assetsQueryKey = useMemo(
    () => hrAssetsQueryKey(serverUrl, orgSlug, userId),
    [serverUrl, orgSlug, userId],
  );

  const assetsQuery = useQuery<
    HrSelfAssetsListResult,
    Error & { reason?: PeopleDocsFailureReason }
  >({
    queryKey: assetsQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSelfAssets({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          (outcome.reason === 'not-linked' && employeeLinked)
        ) {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && isStaff && canViewSelfDocs && section === 'assets',
    retry: false,
    staleTime: 30_000,
  });

  const directoryCards = useMemo(
    () => buildSafeDirectoryCards(directoryQuery.data?.items ?? [], highlightedEmployeeId),
    [directoryQuery.data?.items, highlightedEmployeeId],
  );

  const directoryDepartmentChips = useMemo(() => {
    if (knownDepartments.length > 0) return knownDepartments;
    if (directoryQuery.data) {
      return extractDirectoryDepartments(directoryQuery.data.items);
    }
    return [];
  }, [knownDepartments, directoryQuery.data]);

  const absenceDepartmentChips = useMemo(() => {
    if (knownDepartments.length > 0) return knownDepartments;
    if (knownAbsenceDepartments.length > 0) return knownAbsenceDepartments;
    if (absencesQuery.data) {
      return extractDirectoryDepartments(absencesQuery.data.items);
    }
    return [];
  }, [knownDepartments, knownAbsenceDepartments, absencesQuery.data]);

  const policySummary = useMemo(
    () => summarizePolicies(policiesQuery.data ?? []),
    [policiesQuery.data],
  );

  const assetSummary = useMemo(
    () => summarizeAssets(assetsQuery.data ?? []),
    [assetsQuery.data],
  );

  const activeErrorReason = useMemo((): PeopleDocsFailureReason | null => {
    const query =
      section === 'directory'
        ? directoryQuery
        : section === 'absences'
          ? absencesQuery
          : section === 'policies'
            ? policiesQuery
            : assetsQuery;
    if (!query.isError || query.error?.message === 'stale-session') return null;
    return query.error?.reason ?? 'refused';
  }, [section, directoryQuery, absencesQuery, policiesQuery, assetsQuery]);

  const isStaleError = (q: { isError: boolean; error: Error | null; data: unknown }) =>
    q.isError && q.error?.message === 'stale-session' && q.data === undefined;

  const isSectionLoading =
    (section === 'directory' &&
      canViewTeam &&
      ((directoryQuery.isPending && directoryQuery.isFetching) || isStaleError(directoryQuery))) ||
    (section === 'absences' &&
      canViewTeam &&
      ((absencesQuery.isPending && absencesQuery.isFetching) || isStaleError(absencesQuery))) ||
    (section === 'policies' &&
      canViewSelfDocs &&
      ((policiesQuery.isPending && policiesQuery.isFetching) || isStaleError(policiesQuery))) ||
    (section === 'assets' &&
      canViewSelfDocs &&
      ((assetsQuery.isPending && assetsQuery.isFetching) || isStaleError(assetsQuery)));

  const isSectionRefreshing =
    (section === 'directory' && directoryQuery.isFetching && !directoryQuery.isPending) ||
    (section === 'absences' && absencesQuery.isFetching && !absencesQuery.isPending) ||
    (section === 'policies' && policiesQuery.isFetching && !policiesQuery.isPending) ||
    (section === 'assets' && assetsQuery.isFetching && !assetsQuery.isPending);

  const handleSelectSection = useCallback((next: PeopleDocsSection) => {
    setSection(next);
    setActionSuccess(null);
    setActionError(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);
  }, []);

  const handleRefresh = useCallback(() => {
    if (isReadOnly) return;
    setActionSuccess(null);
    setActionError(null);
    setMfaFeedback(null);
    if (section === 'directory' && canViewTeam) {
      void directoryQuery.refetch();
    } else if (section === 'absences' && canViewTeam) {
      void absencesQuery.refetch();
    } else if (section === 'policies' && canViewSelfDocs) {
      void policiesQuery.refetch();
    } else if (section === 'assets' && canViewSelfDocs) {
      void assetsQuery.refetch();
    }
  }, [
    isReadOnly,
    section,
    canViewTeam,
    canViewSelfDocs,
    directoryQuery,
    absencesQuery,
    policiesQuery,
    assetsQuery,
  ]);

  const handleVerifyMfa = useCallback(async () => {
    if (isReadOnly || verifyingMfa) return;
    const callScope = scopeRef.current;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!isScopeActive(callScope)) return;
      if (!mfa.ok) {
        setMfaFeedback(
          mfa.reason === 'cancelled'
            ? t('stepUp.mfaCancelled')
            : mfa.reason === 'account-mismatch'
              ? t('stepUp.accountMismatch')
              : t('stepUp.mfaFailed'),
        );
        return;
      }
      setNeedsMfaStepUp(false);
      setActionError(null);
      setMfaFeedback(null);
      await qc.invalidateQueries({ queryKey: ['hr', 'directory', serverUrl, orgSlug] });
      await qc.invalidateQueries({ queryKey: ['hr', 'absences', serverUrl, orgSlug] });
      await qc.invalidateQueries({ queryKey: ['hr', 'policies', serverUrl, orgSlug] });
      await qc.invalidateQueries({ queryKey: ['hr', 'assets', serverUrl, orgSlug] });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) setVerifyingMfa(false);
    }
  }, [isReadOnly, verifyingMfa, isScopeActive, qc, serverUrl, orgSlug]);

  const applyMutationFailure = useCallback(
    (reason: PeopleDocsFailureReason, targetQueryPrefix: 'policies' | 'assets') => {
      if (reason === 'kernel-step-up') {
        setNeedsMfaStepUp(true);
        setMfaFeedback(null);
        setActionError(t('stepUp.kernelMfaPrompt'));
        return;
      }
      if (reason === 'module-disabled' || reason === 'auth') {
        onScopeRevoked?.(reason);
        setActionError(t(peopleDocsFailureMessageKey(reason)));
        return;
      }
      if (reason === 'not-linked') {
        if (employeeLinked) {
          onScopeRevoked?.('not-linked');
        }
        setActionError(t('hr.peopleDocs.unlinkedSelfNotice'));
        return;
      }
      setActionError(t(peopleDocsFailureMessageKey(reason)));
      if (
        reason === 'conflict' ||
        reason === 'policy-not-found' ||
        reason === 'asset-not-found' ||
        reason === 'asset-already-cleared'
      ) {
        void qc.invalidateQueries({ queryKey: ['hr', targetQueryPrefix, serverUrl, orgSlug] });
      }
    },
    [employeeLinked, onScopeRevoked, qc, serverUrl, orgSlug],
  );

  const handleTogglePolicyBody = useCallback((id: string) => {
    setExpandedPolicyId((cur) => (cur === id ? null : id));
  }, []);

  const handleAcknowledgePolicy = useCallback(
    async (item: HrSelfPolicyItem) => {
      if (inFlightRef.current || submittingTarget !== null || isReadOnly) return;
      inFlightRef.current = true;
      setSubmittingTarget(`policy:${item.id}`);
      setActionSuccess(null);
      setActionError(null);
      setNeedsMfaStepUp(false);
      setMfaFeedback(null);

      const callScope = scopeRef.current;
      try {
        const outcome = await submitHrSelfPolicyAcknowledge(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => void session.reportKernelError(err),
          },
          { acknowledgementId: item.id },
        );
        if (outcome.ok && isTenantScopeCurrent()) {
          await qc.invalidateQueries({ queryKey: ['hr', 'policies', serverUrl, orgSlug] });
        }
        if (!isScopeActive(callScope)) return;

        if (!outcome.ok) {
          applyMutationFailure(outcome.reason, 'policies');
          return;
        }
        setActionSuccess(t('hr.peopleDocs.policies.ackSuccess', { title: item.policyTitle }));
      } finally {
        if (scopeRef.current === callScope) inFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === callScope) setSubmittingTarget(null);
      }
    },
    [
      submittingTarget,
      isReadOnly,
      client,
      isTenantScopeCurrent,
      qc,
      serverUrl,
      orgSlug,
      isScopeActive,
      applyMutationFailure,
    ],
  );

  const handleToggleAssetNote = useCallback((assetId: string) => {
    setNoteAssetId((cur) => (cur === assetId ? null : assetId));
  }, []);

  const handleChangeAssetNote = useCallback((assetId: string, next: string) => {
    assetNotesRef.current = { ...assetNotesRef.current, [assetId]: next };
    setAssetNotes((cur) => ({ ...cur, [assetId]: next }));
  }, []);

  const handleAcknowledgeAsset = useCallback(
    async (item: HrSelfAssetItem) => {
      if (inFlightRef.current || submittingTarget !== null || isReadOnly) return;
      inFlightRef.current = true;
      setSubmittingTarget(`asset:${item.id}`);
      setActionSuccess(null);
      setActionError(null);
      setNeedsMfaStepUp(false);
      setMfaFeedback(null);

      const callScope = scopeRef.current;
      const submittedNote = assetNotesRef.current[item.id];
      try {
        const outcome = await submitHrSelfAssetAcknowledge(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => void session.reportKernelError(err),
          },
          { assetId: item.id, note: submittedNote },
        );
        if (outcome.ok && isTenantScopeCurrent()) {
          await qc.invalidateQueries({ queryKey: ['hr', 'assets', serverUrl, orgSlug] });
        }
        if (!isScopeActive(callScope)) return;

        if (!outcome.ok) {
          applyMutationFailure(outcome.reason, 'assets');
          return;
        }
        setNoteAssetId((cur) => (cur === item.id ? null : cur));
        if (item.id in assetNotesRef.current) {
          const nextNotes = { ...assetNotesRef.current };
          delete nextNotes[item.id];
          assetNotesRef.current = nextNotes;
        }
        setAssetNotes((cur) => {
          if (!(item.id in cur)) return cur;
          const next = { ...cur };
          delete next[item.id];
          return next;
        });
        setActionSuccess(t('hr.peopleDocs.assets.ackSuccess', { name: item.assetName }));
      } finally {
        if (scopeRef.current === callScope) inFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === callScope) setSubmittingTarget(null);
      }
    },
    [
      submittingTarget,
      isReadOnly,
      client,
      isTenantScopeCurrent,
      qc,
      serverUrl,
      orgSlug,
      isScopeActive,
      applyMutationFailure,
    ],
  );

  const onAcknowledgePolicyRow = useCallback(
    (target: HrSelfPolicyItem) => {
      void handleAcknowledgePolicy(target);
    },
    [handleAcknowledgePolicy],
  );

  const onAcknowledgeAssetRow = useCallback(
    (target: HrSelfAssetItem) => {
      void handleAcknowledgeAsset(target);
    },
    [handleAcknowledgeAsset],
  );

  const listHeader = (
    <View style={{ gap: 12, paddingBottom: 12 }}>
      {headerContent}

      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.peopleDocs.title')}</SectionHeading>
          <Body tone="muted">{t('hr.peopleDocs.subtitle')}</Body>
        </View>
        <SecondaryButton
          label={t('hr.peopleDocs.refresh')}
          disabled={isReadOnly || isSectionRefreshing}
          onPress={handleRefresh}
        />
      </View>

      {employeeLinked && staffMilestones.length > 0 ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
          ]}
        >
          <View style={styles.row}>
            <SectionHeading>{t('hr.jobPay.staffMilestones.title')}</SectionHeading>
            <Badge tone="info" label={t('hr.jobPay.staffMilestones.salaryFreeBadge')} />
          </View>
          <Body tone="muted">{t('hr.jobPay.staffMilestones.subtitle')}</Body>
          {staffMilestones.map((milestone) => (
            <View
              key={milestone.id}
              style={{
                borderTopWidth: 1,
                borderTopColor: palette.border,
                paddingTop: 8,
                gap: 2,
              }}
            >
              <View style={styles.row}>
                <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                  {t(milestone.labelKey)}
                </Text>
                {milestone.date ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {formatDateShort(milestone.date, locale)}
                  </Text>
                ) : null}
              </View>
              {milestone.detail ? (
                <Text style={[styles.meta, { color: palette.text }]}>{milestone.detail}</Text>
              ) : null}
              {milestone.secondaryDetail ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.jobPay.staffMilestones.manager', { name: milestone.secondaryDetail })}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityRole="tablist"
        style={{ flexGrow: 0 }}
        contentContainerStyle={styles.actionsRow}
      >
        {HR_PEOPLE_DOCS_SECTIONS.map((sec) => (
          <ChoiceChip
            key={sec}
            accessibilityRole="tab"
            label={t(SECTION_LABEL_KEYS[sec])}
            selected={section === sec}
            onPress={() => handleSelectSection(sec)}
          />
        ))}
      </ScrollView>

      {actionSuccess ? (
        <Banner tone="info">
          <Body>{actionSuccess}</Body>
        </Banner>
      ) : null}

      {needsMfaStepUp || activeErrorReason === 'kernel-step-up' ? (
        <Banner tone="warn">
          <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
          {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
          <PrimaryButton
            label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
            busy={verifyingMfa}
            disabled={isReadOnly}
            onPress={() => void handleVerifyMfa()}
          />
        </Banner>
      ) : actionError ? (
        <Banner tone="danger">
          <Body tone="danger">{actionError}</Body>
        </Banner>
      ) : null}

      {section === 'directory' && canViewTeam ? (
        <View style={{ gap: 10 }}>
          <TextInput
            accessibilityLabel={t('hr.peopleDocs.directory.searchLabel')}
            value={searchInput}
            onChangeText={setSearchInput}
            maxLength={HR_DIRECTORY_SEARCH_MAX}
            placeholder={t('hr.peopleDocs.directory.searchPlaceholder')}
            placeholderTextColor={palette.muted}
            style={[
              styles.input,
              {
                borderColor: palette.border,
                color: palette.text,
                backgroundColor: palette.surface,
              },
            ]}
          />

          {directoryDepartmentChips.length > 0 || directoryDepartmentId !== '' ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flexGrow: 0 }}
              contentContainerStyle={styles.actionsRow}
            >
              <ChoiceChip
                label={t('hr.peopleDocs.directory.deptAll')}
                selected={directoryDepartmentId === ''}
                onPress={() => setDirectoryDepartmentId('')}
              />
              {directoryDepartmentChips.map((dept) => (
                <ChoiceChip
                  key={dept.id}
                  label={`${dept.name} (${dept.count})`}
                  selected={directoryDepartmentId === dept.id}
                  onPress={() => setDirectoryDepartmentId(dept.id)}
                />
              ))}
            </ScrollView>
          ) : null}

          <View style={styles.actionsRow}>
            {directoryQuery.data ? (
              <Badge
                tone="info"
                label={t('hr.peopleDocs.directory.totalActive', {
                  count: String(directoryQuery.data.totalActive),
                })}
              />
            ) : null}
            {(debouncedSearch.length > 0 || directoryDepartmentId !== '') && directoryQuery.data ? (
              <Badge
                tone="info"
                label={t('hr.peopleDocs.directory.showingCount', {
                  count: String(directoryQuery.data.items.length),
                })}
              />
            ) : null}
            {searchInput.length > 0 ||
            directoryDepartmentId !== '' ||
            highlightedEmployeeId !== null ? (
              <SecondaryButton
                label={t('hr.peopleDocs.directory.searchClear')}
                onPress={() => {
                  setSearchInput('');
                  setDebouncedSearch('');
                  setDirectoryDepartmentId('');
                  setHighlightedEmployeeId(null);
                }}
              />
            ) : null}
          </View>
        </View>
      ) : null}

      {section === 'absences' && canViewTeam ? (
        <View style={{ gap: 10 }}>
          <HrTeamLeaveCalendarCard
            serverUrl={serverUrl}
            orgSlug={orgSlug}
            userId={userId}
            locale={locale}
            localizationPack={localizationPack}
            defaultDepartmentId={absenceDepartmentId}
            isActive={isActiveTab && section === 'absences'}
            isReadOnly={isReadOnly}
            onDecided={() => {
              void absencesQuery.refetch();
            }}
            onScopeRevoked={onScopeRevoked}
          />

          <View style={styles.actionsRow}>
            {HR_ABSENCE_WINDOW_PRESETS.map((days) => (
              <ChoiceChip
                key={days}
                label={
                  days === 14
                    ? t('hr.peopleDocs.absences.window14d')
                    : t('hr.peopleDocs.absences.window30d')
                }
                selected={absenceWindowDays === days}
                onPress={() => setAbsenceWindowDays(days)}
              />
            ))}
          </View>

          {absenceDepartmentChips.length > 0 || absenceDepartmentId !== '' ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flexGrow: 0 }}
              contentContainerStyle={styles.actionsRow}
            >
              <ChoiceChip
                label={t('hr.peopleDocs.directory.deptAll')}
                selected={absenceDepartmentId === ''}
                onPress={() => setAbsenceDepartmentId('')}
              />
              {absenceDepartmentChips.map((dept) => (
                <ChoiceChip
                  key={dept.id}
                  label={dept.name}
                  selected={absenceDepartmentId === dept.id}
                  onPress={() => setAbsenceDepartmentId(dept.id)}
                />
              ))}
            </ScrollView>
          ) : null}

          <View style={styles.actionsRow}>
            <Badge
              tone="info"
              label={t('hr.peopleDocs.absences.rangeLabel', {
                start: formatDateShort(absenceWindow.startOn, locale),
                end: formatDateShort(absenceWindow.endOn, locale),
              })}
            />
            {absencesQuery.data ? (
              <Badge
                tone="info"
                label={t('hr.peopleDocs.absences.countBadge', {
                  count: String(absencesQuery.data.items.length),
                })}
              />
            ) : null}
          </View>
        </View>
      ) : null}

      {section === 'policies' && canViewSelfDocs ? (
        <View style={{ gap: 10 }}>
          <View style={styles.actionsRow}>
            {HR_POLICY_FILTERS.map((filter) => (
              <ChoiceChip
                key={filter}
                label={t(POLICY_FILTER_LABEL_KEYS[filter])}
                selected={policyFilter === filter}
                onPress={() => setPolicyFilter(filter)}
              />
            ))}
          </View>

          {policiesQuery.data && policySummary.total > 0 ? (
            <View style={styles.actionsRow}>
              {policyFilter === 'acknowledged' ? (
                <Badge
                  tone="success"
                  label={t('hr.peopleDocs.policies.ackedCountSummary', {
                    count: String(policySummary.acknowledgedCount),
                  })}
                />
              ) : (
                <Badge
                  tone={policySummary.pendingCount > 0 ? 'warn' : 'success'}
                  label={
                    policySummary.pendingCount > 0
                      ? t('hr.peopleDocs.policies.pendingSummary', {
                          count: String(policySummary.pendingCount),
                        })
                      : t('hr.peopleDocs.policies.allDoneSummary')
                  }
                />
              )}
            </View>
          ) : null}

          {policiesQuery.data && policiesQuery.data.length >= HR_SELF_POLICY_LIST_LIMIT ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.peopleDocs.policies.truncatedHint', {
                limit: String(HR_SELF_POLICY_LIST_LIMIT),
              })}
            </Text>
          ) : null}
        </View>
      ) : null}

      {section === 'assets' && canViewSelfDocs && assetsQuery.data ? (
        <View style={styles.actionsRow}>
          <Badge
            tone="info"
            label={t('hr.peopleDocs.assets.summaryAssigned', {
              count: String(assetSummary.assignedCount),
            })}
          />
          {assetSummary.unacknowledgedCount > 0 ? (
            <Badge
              tone="warn"
              label={t('hr.peopleDocs.assets.summaryUnacked', {
                count: String(assetSummary.unacknowledgedCount),
              })}
            />
          ) : null}
          {assetSummary.overdueCount > 0 ? (
            <Badge
              tone="danger"
              label={t('hr.peopleDocs.assets.summaryOverdue', {
                count: String(assetSummary.overdueCount),
              })}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );

  if (!isStaff) {
    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        {headerContent}
        <Banner tone="warn">
          <Body tone="warning">{t('hr.peopleDocs.viewerBlocked')}</Body>
        </Banner>
      </ScrollView>
    );
  }

  const renderSectionStateBanner = (): ReactNode => {
    if ((section === 'directory' || section === 'absences') && !canViewTeam) {
      return (
        <Banner tone="info">
          <Body>
            {employeeLinked && employeeStatus === 'ended'
              ? t('hr.peopleDocs.endedTeamNotice')
              : t('hr.peopleDocs.unlinkedTeamNotice')}
          </Body>
        </Banner>
      );
    }
    if ((section === 'policies' || section === 'assets') && !canViewSelfDocs) {
      return (
        <Banner tone="info">
          <Body>{t('hr.peopleDocs.unlinkedSelfNotice')}</Body>
        </Banner>
      );
    }
    if (isSectionLoading) {
      const loadingKey: MessageKey =
        section === 'directory'
          ? 'hr.peopleDocs.directory.loading'
          : section === 'absences'
            ? 'hr.peopleDocs.absences.loading'
            : section === 'policies'
              ? 'hr.peopleDocs.policies.loading'
              : 'hr.peopleDocs.assets.loading';
      return (
        <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t(loadingKey)} />
          <Body tone="muted">{t(loadingKey)}</Body>
        </View>
      );
    }
    if (activeErrorReason === 'kernel-step-up') {
      return <View />;
    }
    if (activeErrorReason) {
      if (activeErrorReason === 'not-linked') {
        return (
          <Banner tone="info">
            <Body>
              {section === 'policies' || section === 'assets'
                ? t('hr.peopleDocs.unlinkedSelfNotice')
                : t('hr.peopleDocs.unlinkedTeamNotice')}
            </Body>
          </Banner>
        );
      }
      const tone =
        activeErrorReason === 'module-disabled'
          ? 'info'
          : activeErrorReason === 'offline' || activeErrorReason === 'forbidden'
            ? 'warn'
            : 'danger';
      return (
        <Banner tone={tone}>
          <Body tone={tone === 'danger' ? 'danger' : tone === 'warn' ? 'warning' : 'normal'}>
            {t(peopleDocsFailureMessageKey(activeErrorReason))}
          </Body>
          {activeErrorReason !== 'auth' && activeErrorReason !== 'forbidden' ? (
            <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
          ) : null}
        </Banner>
      );
    }
    return undefined;
  };

  const stateBanner = renderSectionStateBanner();

  if (section === 'directory') {
    const emptyComponent = stateBanner ?? (
      <Banner tone="info">
        <Body>
          {debouncedSearch.length > 0 || directoryDepartmentId !== ''
            ? t('hr.peopleDocs.directory.emptyFiltered')
            : t('hr.peopleDocs.directory.empty')}
        </Body>
      </Banner>
    );
    return (
      <FlatList
        key="directory"
        data={stateBanner ? [] : directoryCards}
        keyExtractor={(item) => item.id}
        keyboardShouldPersistTaps="handled"
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
        ItemSeparatorComponent={RowSeparator}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={<View>{emptyComponent}</View>}
        ListFooterComponent={undefined}
        refreshControl={
          !isReadOnly ? (
            <RefreshControl refreshing={isSectionRefreshing} onRefresh={handleRefresh} />
          ) : undefined
        }
        renderItem={({ item }) => <DirectoryCardRow item={item} />}
      />
    );
  }

  if (section === 'absences') {
    const absenceItems = stateBanner ? [] : (absencesQuery.data?.items ?? []);
    const emptyComponent = stateBanner ?? (
      <Banner tone="info">
        <Body>{t('hr.peopleDocs.absences.empty')}</Body>
      </Banner>
    );
    return (
      <FlatList
        key="absences"
        data={absenceItems}
        keyExtractor={(item) => `${item.source}:${item.requestId}`}
        keyboardShouldPersistTaps="handled"
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
        ItemSeparatorComponent={RowSeparator}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={<View>{emptyComponent}</View>}
        ListFooterComponent={undefined}
        refreshControl={
          !isReadOnly ? (
            <RefreshControl refreshing={isSectionRefreshing} onRefresh={handleRefresh} />
          ) : undefined
        }
        renderItem={({ item }) => <AbsenceCardRow item={item} locale={locale} />}
      />
    );
  }

  if (section === 'policies') {
    const policyItems = stateBanner ? [] : (policiesQuery.data ?? []);
    const emptyKey: MessageKey =
      policyFilter === 'pending'
        ? 'hr.peopleDocs.policies.emptyPending'
        : policyFilter === 'acknowledged'
          ? 'hr.peopleDocs.policies.emptyAcknowledged'
          : 'hr.peopleDocs.policies.empty';
    const emptyComponent = stateBanner ?? (
      <Banner tone="info">
        <Body>{t(emptyKey)}</Body>
      </Banner>
    );
    return (
      <FlatList
        key="policies"
        data={policyItems}
        keyExtractor={(item) => item.id}
        keyboardShouldPersistTaps="handled"
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
        ItemSeparatorComponent={RowSeparator}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={<View>{emptyComponent}</View>}
        ListFooterComponent={undefined}
        refreshControl={
          !isReadOnly ? (
            <RefreshControl refreshing={isSectionRefreshing} onRefresh={handleRefresh} />
          ) : undefined
        }
        renderItem={({ item }) => (
          <PolicyCardRow
            item={item}
            locale={locale}
            expanded={expandedPolicyId === item.id}
            busy={submittingTarget !== null}
            submittingThis={submittingTarget === `policy:${item.id}`}
            onToggleExpand={handleTogglePolicyBody}
            onAcknowledge={onAcknowledgePolicyRow}
          />
        )}
      />
    );
  }

  const assetItems = stateBanner ? [] : (assetsQuery.data ?? []);
  const emptyComponent = stateBanner ?? (
    <Banner tone="info">
      <Body>{t('hr.peopleDocs.assets.empty')}</Body>
    </Banner>
  );
  return (
    <FlatList
      key="assets"
      data={assetItems}
      keyExtractor={(item) => item.id}
      keyboardShouldPersistTaps="handled"
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      ItemSeparatorComponent={RowSeparator}
      ListHeaderComponent={listHeader}
      ListEmptyComponent={<View>{emptyComponent}</View>}
      ListFooterComponent={undefined}
      refreshControl={
        !isReadOnly ? (
          <RefreshControl refreshing={isSectionRefreshing} onRefresh={handleRefresh} />
        ) : undefined
      }
      renderItem={({ item }) => (
        <AssetCardRow
          item={item}
          locale={locale}
          noteOpen={noteAssetId === item.id}
          noteText={assetNotes[item.id] ?? ''}
          busy={submittingTarget !== null}
          submittingThis={submittingTarget === `asset:${item.id}`}
          onToggleNote={handleToggleAssetNote}
          onChangeNote={handleChangeAssetNote}
          onAcknowledge={onAcknowledgeAssetRow}
        />
      )}
    />
  );
}
