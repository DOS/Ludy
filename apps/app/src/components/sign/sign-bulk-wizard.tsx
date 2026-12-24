// SPDX-License-Identifier: AGPL-3.0-only
// 5-step accessible wizard for Bulk Send from One Template (#6297, Slice 8b).
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  CONTACT_PAGE_MAX,
  SIGN_BULK_CHECK_HEADERS_MAX,
  SIGN_BULK_CHECK_SAMPLE_ROWS_MAX,
  SIGN_DOCX_MAX_VAR_VALUE_CHARS,
} from '@ludy/kernel-contract';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Stepper } from '@ludy/ui/components/stepper';
import { StickyActionBar } from '@ludy/ui/components/sticky-action-bar';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { client, errorMessage, isStepUpRequired, orpc } from '../../lib/api.ts';
import { getConfig } from '../../lib/auth.ts';
import type { ParsedCsv } from '../../lib/contact-csv.ts';
import {
  SIGN_BULK_CHECK_ROWS_MAX,
  SIGN_BULK_MAX_RECIPIENTS,
  SIGN_BULK_MFA_THRESHOLD,
  signApi,
  useCheckSignBulkListMutation,
  useCreateSignBulkMutation,
  type SignBulkCheckListResult,
  type SignBulkCreateInput,
  type SignBulkSourceKind,
  type SignDeliveryMode,
  type SignTemplateDetail,
  type SignTemplateSummary,
} from '../../lib/sign-api.ts';
import {
  analyzeBulkPreflight,
  buildPreflightErrorRowsCsv,
  cleanBulkDraftRows,
  cleanBulkParsedTable,
  cleanSingleLineBulkCell,
} from '../../features/sign/bulk-csv-preflight.ts';
import {
  BULK_TEAM_ROLES,
  buildTeamBulkDraftRows,
  countTeamMembersByRole,
  filterTeamMembers,
  normalizeTeamMembers,
  resolveTeamMemberDisplayName,
  selectTeamRosterIds,
  type BulkTeamMemberCandidate,
  type BulkTeamRoleFilter,
} from '../../features/sign/bulk-team-roster.ts';
import {
  BulkFileParseError,
  applyServerHeaderSuggestions,
  buildMappedBulkDraftRows,
  buildSampleBulkCsv,
  downloadBulkCsvFile,
  evaluateBulkTemplateEligibility,
  guessBulkColumnMapping,
  isBulkSpreadsheetXlsx,
  parseBulkSpreadsheetFile,
  validateBulkDraftRows,
  type BulkDraftRowInput,
  type BulkTargetField,
} from '../../lib/sign-bulk-csv.ts';
import { toast } from '../../lib/toast.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { SignBulkPreflightPanel, formatPreflightRowIssue } from './SignBulkPreflightPanel.tsx';
import { VyInviteComposer } from './vy-invite-composer.tsx';
import { StepUpPrompt } from '../two-factor.tsx';
import { DataTable, Empty, ErrorText, ListSkeleton, LoadError } from '../ui.tsx';

const SIGN_BULK_MAX_EXPIRES_DAYS = 30;
const SIGN_BULK_MAX_CHECK_LIST_JSON_BYTES = 800_000;
const SIGN_BULK_MAX_CREATE_JSON_BYTES = 900_000;
const PREVIEW_PAGE_SIZE = 25;

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isRpcErrorCode(error: unknown, code: string): boolean {
  return (error as { code?: unknown } | null)?.code === code;
}

type WizardStep = 1 | 2 | 3 | 4 | 5;
type SourceMode = 'file' | 'crm' | 'team';

interface CrmContactCandidate {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
}

export interface SignBulkTeamPickerProps {
  members: readonly BulkTeamMemberCandidate[];
  loading: boolean;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  skippedDuplicateEmails: number;
  selectedIds: readonly string[];
  roleFilter: BulkTeamRoleFilter;
  onRoleFilterChange: (role: BulkTeamRoleFilter) => void;
  search: string;
  onSearchChange: (search: string) => void;
  onSelectAllActive: () => void;
  onSelectFiltered: () => void;
  onClearSelection: () => void;
  onToggleMember: (userId: string) => void;
  capHit: boolean;
  hasMergeVariables: boolean;
}

export function SignBulkTeamPicker({
  members,
  loading,
  error,
  isFetching,
  onRetry,
  skippedDuplicateEmails,
  selectedIds,
  roleFilter,
  onRoleFilterChange,
  search,
  onSearchChange,
  onSelectAllActive,
  onSelectFiltered,
  onClearSelection,
  onToggleMember,
  capHit,
  hasMergeVariables,
}: SignBulkTeamPickerProps) {
  const t = useTranslations('sign.bulk');

  const roleCounts = useMemo(() => countTeamMembersByRole(members), [members]);
  const filteredMembers = useMemo(
    () => filterTeamMembers(members, { role: roleFilter, search }),
    [members, roleFilter, search],
  );
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const activeSelectedCount = useMemo(
    () => members.filter((m) => selectedSet.has(m.userId)).length,
    [members, selectedSet],
  );
  const hasActiveFilter = roleFilter !== 'all' || search.trim().length > 0;
  const excludedCount = Math.max(0, members.length - activeSelectedCount);
  const showCapNotice = capHit || members.length > SIGN_BULK_MAX_RECIPIENTS;

  return (
    <div className="space-y-3 border-t border-border pt-4" data-testid="sign-bulk-team-picker">
      {loading ? (
        <ListSkeleton rows={3} />
      ) : error ? (
        <LoadError error={error} refetch={onRetry} isFetching={isFetching} />
      ) : members.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('teamEmptyHint')}</p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="sign-bulk-team-search">{t('teamSearchLabel')}</Label>
              <Input
                id="sign-bulk-team-search"
                className="min-h-11"
                value={search}
                placeholder={t('teamSearchPlaceholder')}
                onChange={(e) => onSearchChange(e.target.value)}
                data-testid="sign-bulk-team-search"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sign-bulk-team-role-filter">{t('teamRoleFilterLabel')}</Label>
              <NativeSelect
                id="sign-bulk-team-role-filter"
                className="min-h-11"
                value={roleFilter}
                onChange={(e) => onRoleFilterChange(e.target.value as BulkTeamRoleFilter)}
                data-testid="sign-bulk-team-role-filter"
              >
                <NativeSelectOption value="all">
                  {t('teamRoleAll', { count: String(roleCounts.all) })}
                </NativeSelectOption>
                {BULK_TEAM_ROLES.map((role) => (
                  <NativeSelectOption key={role} value={role}>
                    {t('teamRoleOption', {
                      role: t(`teamRoles.${role}`),
                      count: String(roleCounts[role]),
                    })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={onSelectAllActive}
              data-testid="sign-bulk-team-select-all-active"
            >
              {t('teamSelectAllActive', {
                count: String(Math.min(members.length, SIGN_BULK_MAX_RECIPIENTS)),
              })}
            </Button>
            {hasActiveFilter && filteredMembers.length > 0 ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={onSelectFiltered}
                data-testid="sign-bulk-team-select-filtered"
              >
                {t('teamSelectFiltered', { count: String(filteredMembers.length) })}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={onClearSelection}
              data-testid="sign-bulk-team-clear"
            >
              {t('teamClearSelection')}
            </Button>
          </div>

          <p className="text-xs text-muted-foreground" aria-live="polite" data-testid="sign-bulk-team-selected-count">
            {t('teamSelectedCount', {
              count: String(activeSelectedCount),
              excluded: String(excludedCount),
            })}
          </p>

          {showCapNotice ? (
            <Alert data-testid="sign-bulk-team-cap-alert">
              <AlertDescription>{t('teamCapNotice')}</AlertDescription>
            </Alert>
          ) : null}

          {skippedDuplicateEmails > 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="sign-bulk-team-dedupe-hint">
              {t('teamDuplicateEmailSkippedHint', { count: String(skippedDuplicateEmails) })}
            </p>
          ) : null}

          {hasMergeVariables ? (
            <p className="text-xs text-muted-foreground">{t('teamMergeHint')}</p>
          ) : null}

          {filteredMembers.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('teamFilteredEmptyHint')}</p>
          ) : (
            <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {filteredMembers.map((member) => {
                const isChecked = selectedSet.has(member.userId);
                const boxId = `sign-bulk-team-${member.userId}`;
                const displayName = resolveTeamMemberDisplayName(member, true) || member.email;
                return (
                  <label
                    key={member.userId}
                    htmlFor={boxId}
                    className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-sm hover:bg-muted/30"
                  >
                    <span className="flex min-w-0 items-center gap-3">
                      <Checkbox
                        id={boxId}
                        checked={isChecked}
                        onCheckedChange={() => onToggleMember(member.userId)}
                        data-testid={`sign-bulk-team-checkbox-${member.userId}`}
                      />
                      <span className="min-w-0 truncate font-medium text-foreground">{displayName}</span>
                      <Badge variant="outline" className="shrink-0 text-xs">
                        {t(`teamRoles.${member.role}`)}
                      </Badge>
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {member.email || t('crmNoEmailNote')}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export interface SignBulkWizardProps {
  templates: readonly SignTemplateSummary[];
  templatesLoading: boolean;
  templatesError: unknown;
  onRetryTemplates: () => void;
  selectedTemplateId: string;
  onSelectTemplateId: (templateId: string) => void;
  templateDetail: SignTemplateDetail | null;
  templateDetailLoading: boolean;
  templateDetailError: unknown;
  onRetryTemplateDetail: () => void;
  teamMembers?: readonly BulkTeamMemberCandidate[] | undefined;
  onCancel?: (() => void) | undefined;
  onBatchCreated: (bulkSendId: string) => void;
}

export function SignBulkWizard({
  templates,
  templatesLoading,
  templatesError,
  onRetryTemplates,
  selectedTemplateId,
  onSelectTemplateId,
  templateDetail,
  templateDetailLoading,
  templateDetailError,
  onRetryTemplateDetail,
  teamMembers: propTeamMembers,
  onCancel,
  onBatchCreated,
}: SignBulkWizardProps) {
  const t = useTranslations('sign.bulk');
  const preflightT = useTranslations('sign.bulk.preflight');
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const [step, setStep] = useState<WizardStep>(1);
  const [sourceMode, setSourceMode] = useState<SourceMode>('file');
  const [parsedFile, setParsedFile] = useState<{
    sourceSeq: number;
    name: string;
    kind: 'csv' | 'xlsx';
    table: ParsedCsv;
  } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [columnMapping, setColumnMapping] = useState<(BulkTargetField | null)[]>([]);
  const [lastCleanSummary, setLastCleanSummary] = useState<string | null>(null);

  const [crmSearch, setCrmSearch] = useState('');
  const [debouncedCrmSearch, setDebouncedCrmSearch] = useState('');
  const [previewPage, setPreviewPage] = useState(0);
  const [selectedCrmIds, setSelectedCrmIds] = useState<string[]>([]);
  const [selectedCrmContactsMap, setSelectedCrmContactsMap] = useState<Record<string, CrmContactCandidate>>({});
  const [crmTrimmedIds, setCrmTrimmedIds] = useState<string[]>([]);
  const [crmMergeOverrides, setCrmMergeOverrides] = useState<Record<string, Record<string, string>>>({});

  const [teamSearch, setTeamSearch] = useState('');
  const [teamRoleFilter, setTeamRoleFilter] = useState<BulkTeamRoleFilter>('all');
  const [selectedTeamIds, setSelectedTeamIds] = useState<string[]>([]);
  const [teamTrimmedIds, setTeamTrimmedIds] = useState<string[]>([]);
  const [teamMergeOverrides, setTeamMergeOverrides] = useState<Record<string, Record<string, string>>>({});
  const [teamCapHit, setTeamCapHit] = useState(false);

  const [batchTitle, setBatchTitle] = useState('');
  const [deliveryMode, setDeliveryMode] = useState<SignDeliveryMode>('email');
  const [requireEmailOtp, setRequireEmailOtp] = useState(false);
  const [allowDelegation, setAllowDelegation] = useState(false);
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [expiresInDays, setExpiresInDays] = useState('');
  const [confirmedFingerprint, setConfirmedFingerprint] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [stepUpToken, setStepUpToken] = useState<number | null>(null);
  const [isParsingFile, setIsParsingFile] = useState(false);
  const [isLaunching, setIsLaunching] = useState(false);

  const [vyCheckState, setVyCheckState] = useState<{
    requestKey: string;
    result: SignBulkCheckListResult;
  } | null>(null);
  const [vyCheckDismissed, setVyCheckDismissed] = useState(false);
  const [vyCheckedFingerprint, setVyCheckedFingerprint] = useState<string | null>(null);

  const initializedTplRef = useRef<string | null>(null);
  const lastGuessedKeyRef = useRef<string | null>(null);
  const pendingCreateRef = useRef<{ fingerprint: string; payload: SignBulkCreateInput } | null>(null);
  const fileReadSeqRef = useRef(0);
  const checkSeqRef = useRef(0);
  const stepUpTokenRef = useRef(0);
  const launchInFlightRef = useRef(false);
  const launchSessionSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      fileReadSeqRef.current += 1;
      checkSeqRef.current += 1;
      stepUpTokenRef.current += 1;
      launchSessionSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (step !== 5) {
      launchSessionSeqRef.current += 1;
      launchInFlightRef.current = false;
      setIsLaunching(false);
      setSubmitError(null);
      if (stepUpToken !== null) {
        stepUpTokenRef.current += 1;
        setStepUpToken(null);
        pendingCreateRef.current = null;
      }
    }
  }, [step, stepUpToken]);

  const eligibility = useMemo(
    () => (templateDetail ? evaluateBulkTemplateEligibility(templateDetail) : null),
    [templateDetail],
  );
  const mergeVariables = eligibility?.mergeVariables ?? [];

  useEffect(() => {
    if (!templateDetail || !eligibility) return;
    if (initializedTplRef.current === templateDetail.template.id) return;
    initializedTplRef.current = templateDetail.template.id;
    setBatchTitle(templateDetail.template.title);
    setSubject(templateDetail.template.subject ?? '');
    setMessage(templateDetail.template.message ?? '');
    if (eligibility.targetRole) {
      setDeliveryMode(eligibility.targetRole.deliveryMode);
      setRequireEmailOtp(eligibility.targetRole.requireEmailOtp);
    }
    setConfirmedFingerprint(null);
    setLastCleanSummary(null);
    setSubmitError(null);
    stepUpTokenRef.current += 1;
    setStepUpToken(null);
    pendingCreateRef.current = null;
    checkSeqRef.current += 1;
    setVyCheckState(null);
    setVyCheckDismissed(false);
    setVyCheckedFingerprint(null);
  }, [templateDetail, eligibility]);

  // Re-guess mappings only when a new spreadsheet loads or template merge variables change
  // (in-place pre-flight row cleanup preserves sourceSeq and keeps user/Vy column mappings intact).
  useEffect(() => {
    if (!parsedFile) {
      lastGuessedKeyRef.current = null;
      return;
    }
    const guessKey = `${parsedFile.sourceSeq}|${mergeVariables.join('|')}`;
    if (lastGuessedKeyRef.current === guessKey) return;
    lastGuessedKeyRef.current = guessKey;
    setColumnMapping(guessBulkColumnMapping(parsedFile.table.header, mergeVariables));
    setLastCleanSummary(null);
    checkSeqRef.current += 1;
    setVyCheckState(null);
    setVyCheckDismissed(false);
    setVyCheckedFingerprint(null);
  }, [parsedFile, mergeVariables.join('|')]);

  const hasOrgAppsQuery = Boolean(
    (orpc as { org?: { apps?: { queryOptions?: () => unknown } } }).org?.apps?.queryOptions,
  );
  const orgAppsQuery = useQuery(
    hasOrgAppsQuery
      ? {
          ...orpc.org.apps.queryOptions(),
          enabled: step >= 2,
          retry: false,
        }
      : {
          queryKey: ['org', 'apps', 'bulk-noop'],
          queryFn: async () => null,
          enabled: false,
        },
  );
  const crmEnabled = Boolean(orgAppsQuery.data?.apps.find((a) => a.id === 'crm')?.effective === true);

  useEffect(() => {
    const trimmed = crmSearch.trim();
    const timer = setTimeout(() => {
      setDebouncedCrmSearch(trimmed);
    }, 250);
    return () => clearTimeout(timer);
  }, [crmSearch]);

  const hasCrmContactsClient = Boolean(
    (client as { crm?: { contacts?: { list?: unknown } } }).crm?.contacts?.list,
  );
  const crmContactsQuery = useInfiniteQuery({
    queryKey: ['crm', 'contacts', 'bulk-picker', CONTACT_PAGE_MAX, debouncedCrmSearch],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      if (!hasCrmContactsClient) return { items: [], next: null };
      return client.crm.contacts.list({
        limit: CONTACT_PAGE_MAX,
        ...(debouncedCrmSearch
          ? { filters: { v: 1 as const, all: [{ field: 'search', op: 'contains' as const, value: debouncedCrmSearch }] } }
          : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      });
    },
    getNextPageParam: (lastPage) => lastPage?.next ?? undefined,
    enabled: step >= 2 && sourceMode === 'crm' && crmEnabled && hasCrmContactsClient,
    retry: false,
  });

  const crmContacts = useMemo<CrmContactCandidate[]>(() => {
    const seen = new Set<string>();
    const list: CrmContactCandidate[] = [];
    for (const page of crmContactsQuery.data?.pages ?? []) {
      for (const c of page?.items ?? []) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        list.push({
          id: c.id,
          name: c.name,
          email: c.email ?? null,
          phone: c.phone ?? null,
        });
      }
    }
    return list;
  }, [crmContactsQuery.data]);

  const filteredCrmContacts = useMemo(() => {
    const q = crmSearch.trim().toLowerCase();
    if (!q) return crmContacts;
    return crmContacts.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        (c.email ?? '').toLowerCase().includes(q) ||
        (c.phone ?? '').toLowerCase().includes(q),
    );
  }, [crmContacts, crmSearch]);

  const selectedCrmRows = useMemo<BulkDraftRowInput[]>(() => {
    const byId = new Map(crmContacts.map((c) => [c.id, c]));
    const trimmedSet = new Set(crmTrimmedIds);
    return selectedCrmIds
      .map((id, idx): BulkDraftRowInput | null => {
        const contact = byId.get(id) ?? selectedCrmContactsMap[id];
        if (!contact) return null;
        const shouldTrim = trimmedSet.has(id);
        return {
          rowIndex: idx + 1,
          name: shouldTrim ? cleanSingleLineBulkCell(contact.name) : contact.name,
          email: shouldTrim ? cleanSingleLineBulkCell(contact.email ?? '') : (contact.email ?? ''),
          phone: shouldTrim ? cleanSingleLineBulkCell(contact.phone ?? '') : (contact.phone ?? ''),
          crmPartyId: contact.id,
          mergeValues: crmMergeOverrides[contact.id] ?? {},
          rawCells: {},
        };
      })
      .filter((r): r is BulkDraftRowInput => r !== null);
  }, [crmContacts, crmTrimmedIds, selectedCrmContactsMap, selectedCrmIds, crmMergeOverrides]);

  const hasOrgQuery = Boolean(
    (orpc as { org?: { get?: { queryOptions?: () => unknown } } }).org?.get?.queryOptions,
  );
  const orgMembersQuery = useQuery(
    hasOrgQuery
      ? {
          ...orpc.org.get.queryOptions(),
          enabled: step >= 2 && sourceMode === 'team' && propTeamMembers === undefined,
          retry: false,
        }
      : {
          queryKey: ['org', 'get', 'bulk-team-noop'],
          queryFn: async () => null,
          enabled: false,
        },
  );

  const normalizedTeamRoster = useMemo(
    () => normalizeTeamMembers(propTeamMembers ?? orgMembersQuery.data?.members ?? []),
    [propTeamMembers, orgMembersQuery.data?.members],
  );
  const teamMembers = normalizedTeamRoster.members;
  const filteredTeamMembers = useMemo(
    () => filterTeamMembers(teamMembers, { role: teamRoleFilter, search: teamSearch }),
    [teamMembers, teamRoleFilter, teamSearch],
  );

  const selectedTeamBundle = useMemo(
    () =>
      buildTeamBulkDraftRows({
        members: teamMembers,
        selectedIds: selectedTeamIds,
        mergeOverrides: teamMergeOverrides,
        trimmedIds: teamTrimmedIds,
      }),
    [teamMembers, selectedTeamIds, teamMergeOverrides, teamTrimmedIds],
  );
  const selectedTeamRows = selectedTeamBundle.rows;
  const selectedTeamUserIdByRowIndex = useMemo(() => {
    const map = new Map<number, string>();
    selectedTeamBundle.rowUserIds.forEach((userId, idx) => {
      map.set(idx + 1, userId);
    });
    return map;
  }, [selectedTeamBundle.rowUserIds]);

  const fileDraftRows = useMemo<BulkDraftRowInput[]>(() => {
    if (!parsedFile) return [];
    return buildMappedBulkDraftRows(parsedFile.table, columnMapping, mergeVariables);
  }, [parsedFile, columnMapping, mergeVariables]);

  const activeDraftRows =
    sourceMode === 'file' ? fileDraftRows : sourceMode === 'crm' ? selectedCrmRows : selectedTeamRows;
  const validation = useMemo(
    () =>
      validateBulkDraftRows(activeDraftRows, {
        deliveryMode,
        requireEmailOtp,
        mergeVariables,
        requireMergeValues: Boolean(eligibility?.hasSourceDocx && mergeVariables.length > 0),
      }),
    [activeDraftRows, deliveryMode, requireEmailOtp, mergeVariables, eligibility?.hasSourceDocx],
  );

  const preflightReport = useMemo(
    () =>
      analyzeBulkPreflight({
        rows: activeDraftRows,
        rawTable: sourceMode === 'file' ? (parsedFile?.table ?? null) : null,
        columnMapping: sourceMode === 'file' ? columnMapping : undefined,
        deliveryMode,
        requireEmailOtp,
        mergeVariables,
        requireMergeValues: Boolean(eligibility?.hasSourceDocx && mergeVariables.length > 0),
      }),
    [
      activeDraftRows,
      sourceMode,
      parsedFile?.table,
      columnMapping,
      deliveryMode,
      requireEmailOtp,
      mergeVariables,
      eligibility?.hasSourceDocx,
    ],
  );

  const recipientsFingerprint = useMemo(
    () =>
      JSON.stringify({
        templateId: templateDetail?.template.id ?? '',
        templateVersion: templateDetail?.template.version ?? null,
        sourceMode,
        deliveryMode,
        requireEmailOtp,
        recipients: validation.validRecipients,
      }),
    [
      templateDetail?.template.id,
      templateDetail?.template.version,
      sourceMode,
      deliveryMode,
      requireEmailOtp,
      validation.validRecipients,
    ],
  );

  const draftFingerprint = useMemo(
    () =>
      JSON.stringify({
        recipientsFingerprint,
        batchTitle: batchTitle.trim(),
        subject: subject.trim(),
        message: message.trim(),
        allowDelegation,
        expiresInDays: expiresInDays.trim(),
        fileKind: parsedFile?.kind ?? '',
      }),
    [recipientsFingerprint, batchTitle, subject, message, allowDelegation, expiresInDays, parsedFile?.kind],
  );

  const createPayloadBytes = useMemo(
    () =>
      utf8ByteLength(
        JSON.stringify({
          templateId: templateDetail?.template.id ?? '',
          expectedTemplateVersion: templateDetail?.template.version,
          title: batchTitle.trim(),
          subject: subject.trim() || null,
          message: message.trim() || null,
          deliveryMode,
          requireEmailOtp,
          allowDelegation,
          recipients: validation.validRecipients,
        }),
      ),
    [
      templateDetail?.template.id,
      templateDetail?.template.version,
      batchTitle,
      subject,
      message,
      deliveryMode,
      requireEmailOtp,
      allowDelegation,
      validation.validRecipients,
    ],
  );
  const createPayloadTooLarge = createPayloadBytes > SIGN_BULK_MAX_CREATE_JSON_BYTES;

  const normalizedCheckHeaders = useMemo(
    () =>
      (sourceMode === 'file' && parsedFile
        ? parsedFile.table.header
        : ['name', 'email', 'phone', ...mergeVariables]
      )
        .slice(0, SIGN_BULK_CHECK_HEADERS_MAX)
        .map((h) => h.trim().slice(0, 120)),
    [sourceMode, parsedFile, mergeVariables],
  );

  const currentCheckKey = useMemo(
    () =>
      JSON.stringify({
        templateId: templateDetail?.template.id ?? '',
        templateVersion: templateDetail?.template.version ?? null,
        sourceMode,
        deliveryMode,
        requireEmailOtp,
        headers: normalizedCheckHeaders,
        columnMapping,
        recipientsFingerprint,
      }),
    [
      templateDetail?.template.id,
      templateDetail?.template.version,
      sourceMode,
      deliveryMode,
      requireEmailOtp,
      normalizedCheckHeaders,
      columnMapping,
      recipientsFingerprint,
    ],
  );

  const vyCheckResult =
    vyCheckState && vyCheckState.requestKey === currentCheckKey ? vyCheckState.result : null;

  const confirmed = confirmedFingerprint === draftFingerprint;
  const vyAiChecked = vyCheckedFingerprint === recipientsFingerprint;

  const systemAiOn = getConfig().aiEnabled === true;
  const aiAvailability = useAiAvailability('sign', { enabled: step === 3 });
  const vyDisabledReason = !systemAiOn
    ? t('vyDisabledOffReason')
    : aiAvailability.status === 'off'
      ? t('vyDisabledOffReason')
      : aiAvailability.status === 'budgetStop'
        ? t('vyDisabledBudgetReason')
        : null;
  const vyButtonDisabled = vyDisabledReason !== null;

  const checkListMutation = useCheckSignBulkListMutation();
  const createMutation = useCreateSignBulkMutation();

  const handleFilePicked = async (file: File | null) => {
    const seq = ++fileReadSeqRef.current;
    checkSeqRef.current += 1;
    setFileError(null);
    setLastCleanSummary(null);
    setVyCheckState(null);
    setVyCheckDismissed(false);
    setVyCheckedFingerprint(null);
    if (!file) {
      setIsParsingFile(false);
      lastGuessedKeyRef.current = null;
      setParsedFile(null);
      setColumnMapping([]);
      return;
    }
    setIsParsingFile(true);
    try {
      const table = await parseBulkSpreadsheetFile(file);
      if (seq !== fileReadSeqRef.current) return;
      const kind: 'csv' | 'xlsx' = isBulkSpreadsheetXlsx(file) ? 'xlsx' : 'csv';
      lastGuessedKeyRef.current = `${seq}|${mergeVariables.join('|')}`;
      setParsedFile({ sourceSeq: seq, name: file.name, kind, table });
      setColumnMapping(guessBulkColumnMapping(table.header, mergeVariables));
      setSourceMode('file');
    } catch (error) {
      if (seq !== fileReadSeqRef.current) return;
      lastGuessedKeyRef.current = null;
      setParsedFile(null);
      setColumnMapping([]);
      if (error instanceof BulkFileParseError) {
        setFileError(t(`fileErrors.${error.code}`));
      } else {
        setFileError(errorMessage(error));
      }
    } finally {
      if (seq === fileReadSeqRef.current) {
        setIsParsingFile(false);
      }
    }
  };

  const handlePreflightAutoClean = () => {
    const buildSummary = (trimmedRows: number, removedDuplicates: number): string => {
      if (trimmedRows > 0 && removedDuplicates > 0) {
        return preflightT('cleanSummaryBoth', {
          trimmedRows: String(trimmedRows),
          removedDuplicates: String(removedDuplicates),
        });
      }
      if (trimmedRows > 0) {
        return preflightT('cleanSummaryTrimOnly', { trimmedRows: String(trimmedRows) });
      }
      if (removedDuplicates > 0) {
        return preflightT('cleanSummaryDedupeOnly', { removedDuplicates: String(removedDuplicates) });
      }
      return preflightT('cleanNothingToFix');
    };

    const cleanOptions = {
      mergeVariables,
      requireMergeValues: Boolean(eligibility?.hasSourceDocx && mergeVariables.length > 0),
    };

    if (sourceMode === 'file' && parsedFile) {
      const cleaned = cleanBulkParsedTable(parsedFile.table, columnMapping, cleanOptions);
      const summary = buildSummary(cleaned.trimmedRows, cleaned.removedDuplicateRows);
      setLastCleanSummary(summary);
      if (!cleaned.changed) {
        toast(summary);
        return;
      }
      setParsedFile((prev) => (prev ? { ...prev, table: cleaned.table } : prev));
      setPreviewPage(0);
      setConfirmedFingerprint(null);
      checkSeqRef.current += 1;
      setVyCheckState(null);
      setVyCheckDismissed(false);
      setVyCheckedFingerprint(null);
      toast(summary);
      return;
    }

    if (sourceMode === 'crm') {
      const cleaned = cleanBulkDraftRows(selectedCrmRows, cleanOptions);
      const summary = buildSummary(cleaned.trimmedRows, cleaned.removedDuplicateRows);
      setLastCleanSummary(summary);
      if (!cleaned.changed) {
        toast(summary);
        return;
      }
      if (cleaned.removedCrmPartyIds.length > 0) {
        const dropSet = new Set(cleaned.removedCrmPartyIds);
        setSelectedCrmIds((prev) => prev.filter((id) => !dropSet.has(id)));
        setSelectedCrmContactsMap((prev) => {
          const next = { ...prev };
          for (const id of cleaned.removedCrmPartyIds) {
            delete next[id];
          }
          return next;
        });
      }
      setCrmTrimmedIds((prev) => {
        const nextSet = new Set(prev);
        for (const id of cleaned.removedCrmPartyIds) {
          nextSet.delete(id);
        }
        for (const row of cleaned.rows) {
          if (row.crmPartyId) {
            nextSet.add(row.crmPartyId);
          }
        }
        return [...nextSet];
      });
      setCrmMergeOverrides((prev) => {
        const next: Record<string, Record<string, string>> = { ...prev };
        for (const id of cleaned.removedCrmPartyIds) {
          delete next[id];
        }
        for (const row of cleaned.rows) {
          if (row.crmPartyId && Object.keys(row.mergeValues).length > 0) {
            next[row.crmPartyId] = { ...row.mergeValues };
          }
        }
        return next;
      });
      setPreviewPage(0);
      setConfirmedFingerprint(null);
      checkSeqRef.current += 1;
      setVyCheckState(null);
      setVyCheckDismissed(false);
      setVyCheckedFingerprint(null);
      toast(summary);
      return;
    }

    if (sourceMode === 'team') {
      const cleaned = cleanBulkDraftRows(selectedTeamRows, cleanOptions);
      const summary = buildSummary(cleaned.trimmedRows, cleaned.removedDuplicateRows);
      setLastCleanSummary(summary);
      if (!cleaned.changed) {
        toast(summary);
        return;
      }
      // buildTeamBulkDraftRows already deduplicates by normalized email, so cleaned.rows preserves 1:1 order with rowUserIds.
      const keptUserIds = selectedTeamBundle.rowUserIds;
      const keptUserIdSet = new Set(keptUserIds);
      if (cleaned.removedDuplicateRows > 0) {
        setSelectedTeamIds((prev) => prev.filter((id) => keptUserIdSet.has(id)));
      }
      setTeamTrimmedIds((prev) => {
        const nextSet = new Set(prev.filter((id) => keptUserIdSet.has(id)));
        for (const id of keptUserIds) {
          nextSet.add(id);
        }
        return [...nextSet];
      });
      setTeamMergeOverrides((prev) => {
        const next: Record<string, Record<string, string>> = {};
        for (const [id, vals] of Object.entries(prev)) {
          if (keptUserIdSet.has(id)) {
            next[id] = vals;
          }
        }
        cleaned.rows.forEach((row, idx) => {
          const userId = keptUserIds[idx];
          if (userId && Object.keys(row.mergeValues).length > 0) {
            next[userId] = { ...row.mergeValues };
          }
        });
        return next;
      });
      setPreviewPage(0);
      setConfirmedFingerprint(null);
      checkSeqRef.current += 1;
      setVyCheckState(null);
      setVyCheckDismissed(false);
      setVyCheckedFingerprint(null);
      toast(summary);
    }
  };

  const handleDownloadPreflightErrorsCsv = () => {
    if (preflightReport.errorRows === 0) return;
    const csv = buildPreflightErrorRowsCsv({
      report: preflightReport,
      locale,
      formatIssue: (issue) => formatPreflightRowIssue(issue, preflightT),
      rawTable: sourceMode === 'file' ? (parsedFile?.table ?? null) : null,
      columnMapping: sourceMode === 'file' ? columnMapping : undefined,
      mergeVariables,
    });
    const baseName =
      sourceMode === 'file' && parsedFile?.name
        ? parsedFile.name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 48)
        : 'bulk-send';
    downloadBulkCsvFile(`${baseName || 'bulk-send'}-error-rows.csv`, csv);
    toast(preflightT('downloadedErrorsToast', { count: String(preflightReport.errorRows) }));
  };

  const handleDownloadSample = () => {
    const csv = buildSampleBulkCsv(mergeVariables, locale);
    downloadBulkCsvFile('ludy-bulk-send-sample.csv', csv);
  };

  const toggleCrmContact = (contact: CrmContactCandidate) => {
    setLastCleanSummary(null);
    setSelectedCrmIds((prev) => {
      if (prev.includes(contact.id)) {
        setCrmTrimmedIds((curr) => curr.filter((item) => item !== contact.id));
        return prev.filter((item) => item !== contact.id);
      }
      if (prev.length >= SIGN_BULK_MAX_RECIPIENTS) return prev;
      setSelectedCrmContactsMap((curr) => ({ ...curr, [contact.id]: contact }));
      return [...prev, contact.id];
    });
  };

  const handleSelectAllVisibleCrm = () => {
    setLastCleanSummary(null);
    setSelectedCrmIds((prev) => {
      const merged = [...prev];
      const added: Record<string, CrmContactCandidate> = {};
      for (const item of filteredCrmContacts) {
        if (!merged.includes(item.id) && merged.length < SIGN_BULK_MAX_RECIPIENTS) {
          merged.push(item.id);
          added[item.id] = item;
        }
      }
      if (Object.keys(added).length > 0) {
        setSelectedCrmContactsMap((curr) => ({ ...curr, ...added }));
      }
      return merged;
    });
  };

  const applyTeamSelection = (
    action: 'select_all_active' | 'select_filtered' | 'clear_all' | 'toggle',
    targetUserId?: string,
  ) => {
    setLastCleanSummary(null);
    const result = selectTeamRosterIds({
      allMembers: teamMembers,
      filteredMembers: filteredTeamMembers,
      selectedIds: selectedTeamIds,
      action,
      targetUserId,
    });
    setSelectedTeamIds(result.selectedIds);
    setTeamCapHit(result.capped);
    if (action === 'clear_all') {
      setTeamTrimmedIds([]);
    } else if (action === 'toggle' && targetUserId && !result.selectedIds.includes(targetUserId)) {
      setTeamTrimmedIds((prev) => prev.filter((id) => id !== targetUserId));
    }
  };

  const handleRunVyCheck = async () => {
    if (vyButtonDisabled || !templateDetail || activeDraftRows.length === 0) return;
    const seq = ++checkSeqRef.current;
    const capturedKey = currentCheckKey;
    setVyCheckDismissed(false);

    const buildRowsPayload = (includeSampleRawCells: boolean, maxRows: number) =>
      activeDraftRows.slice(0, maxRows).map((r, idx) => {
        const cappedMergeValues =
          Object.keys(r.mergeValues).length > 0
            ? Object.fromEntries(
                Object.entries(r.mergeValues)
                  .slice(0, SIGN_BULK_CHECK_HEADERS_MAX)
                  .map(([k, v]) => [k.slice(0, 120), v.slice(0, SIGN_DOCX_MAX_VAR_VALUE_CHARS)]),
              )
            : null;
        const cappedRawCells =
          includeSampleRawCells && idx < SIGN_BULK_CHECK_SAMPLE_ROWS_MAX && Object.keys(r.rawCells).length > 0
            ? Object.fromEntries(
                Object.entries(r.rawCells)
                  .slice(0, SIGN_BULK_CHECK_HEADERS_MAX)
                  .map(([k, v]) => [k.slice(0, 120), v.slice(0, 200)]),
              )
            : null;
        return {
          rowIndex: r.rowIndex,
          name: r.name.slice(0, 200),
          email: r.email ? r.email.slice(0, 320) : null,
          phone: r.phone ? r.phone.slice(0, 40) : null,
          ...(cappedMergeValues && Object.keys(cappedMergeValues).length > 0
            ? { mergeValues: cappedMergeValues }
            : {}),
          ...(cappedRawCells && Object.keys(cappedRawCells).length > 0 ? { rawCells: cappedRawCells } : {}),
        };
      });

    const basePayload = {
      templateId: templateDetail.template.id,
      deliveryMode,
      headers: normalizedCheckHeaders,
      useAi: true,
      language: locale,
    } as const;

    let rowsPayload = buildRowsPayload(true, SIGN_BULK_CHECK_ROWS_MAX);
    if (utf8ByteLength(JSON.stringify({ ...basePayload, rows: rowsPayload })) > SIGN_BULK_MAX_CHECK_LIST_JSON_BYTES) {
      rowsPayload = buildRowsPayload(false, SIGN_BULK_CHECK_ROWS_MAX);
    }
    if (utf8ByteLength(JSON.stringify({ ...basePayload, rows: rowsPayload })) > SIGN_BULK_MAX_CHECK_LIST_JSON_BYTES) {
      toast(t('payloadTooLargeError'), 'error');
      return;
    }

    try {
      const res = await checkListMutation.mutateAsync({
        ...basePayload,
        rows: rowsPayload,
      });
      if (seq !== checkSeqRef.current) return;
      setVyCheckState({ requestKey: capturedKey, result: res });
      if (res.ai === 'used') {
        setVyCheckedFingerprint(recipientsFingerprint);
      } else {
        setVyCheckedFingerprint(null);
        if (res.ai === 'off' || res.ai === 'budget') {
          toast(t('vyOffToast'));
        } else if (res.ai === 'busy') {
          toast(t('vyBusyToast'));
        } else if (res.ai === 'failed') {
          toast(t('vyFailedToast'));
        }
      }
    } catch (error) {
      if (seq === checkSeqRef.current) {
        toast(errorMessage(error), 'error');
      }
    }
  };

  const handleApplyVySuggestions = () => {
    if (!vyCheckResult || !parsedFile) return;
    checkSeqRef.current += 1;
    setLastCleanSummary(null);
    setColumnMapping((prev) =>
      applyServerHeaderSuggestions(parsedFile.table.header, prev, vyCheckResult.headerMappings, mergeVariables),
    );
    setVyCheckState(null);
    setVyCheckDismissed(true);
    toast(t('vyAppliedToast'));
  };

  const handleLaunchBatch = async () => {
    if (!templateDetail || !eligibility?.eligible) return;
    if (launchInFlightRef.current || createMutation.isPending) return;
    if (!confirmed || createPayloadTooLarge || validation.invalidRows > 0 || validation.validRecipients.length === 0) {
      setSubmitError(createPayloadTooLarge ? t('payloadTooLargeError') : t('confirmError'));
      return;
    }

    const launchSeq = ++launchSessionSeqRef.current;
    launchInFlightRef.current = true;
    setIsLaunching(true);
    setSubmitError(null);

    const handleTemplateVersionChanged = () => {
      pendingCreateRef.current = null;
      setConfirmedFingerprint(null);
      stepUpTokenRef.current += 1;
      setStepUpToken(null);
      onRetryTemplateDetail();
      setSubmitError(t('templateVersionChangedError'));
    };

    try {
      if ((client as { sign?: { template?: { get?: unknown } } }).sign?.template?.get) {
        const latestDetail = await signApi.getTemplate(templateDetail.template.id);
        if (launchSeq !== launchSessionSeqRef.current) return;
        if (latestDetail.template.version !== templateDetail.template.version) {
          handleTemplateVersionChanged();
          return;
        }
      }

      let expiresAtIso: string | null = null;
      const trimmedDays = expiresInDays.trim();
      if (trimmedDays) {
        if (!/^\d+$/.test(trimmedDays)) {
          setSubmitError(t('expiresInDaysError'));
          return;
        }
        const parsedDays = Number.parseInt(trimmedDays, 10);
        if (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > SIGN_BULK_MAX_EXPIRES_DAYS) {
          setSubmitError(t('expiresInDaysError'));
          return;
        }
        expiresAtIso = new Date(Date.now() + parsedDays * 86_400_000).toISOString();
      } else if (
        typeof templateDetail.template.expiresInHours === 'number' &&
        templateDetail.template.expiresInHours > 0
      ) {
        const cappedHours = Math.min(templateDetail.template.expiresInHours, SIGN_BULK_MAX_EXPIRES_DAYS * 24);
        expiresAtIso = new Date(Date.now() + cappedHours * 3_600_000).toISOString();
      }

      const sourceKind: SignBulkSourceKind =
        sourceMode === 'crm'
          ? 'crm'
          : sourceMode === 'team'
            ? 'manual'
            : parsedFile?.kind === 'xlsx'
              ? 'xlsx'
              : 'csv';

      const reused = pendingCreateRef.current;
      const payload: SignBulkCreateInput =
        reused && reused.fingerprint === draftFingerprint
          ? reused.payload
          : {
              templateId: templateDetail.template.id,
              expectedTemplateVersion: templateDetail.template.version,
              title: batchTitle.trim() || templateDetail.template.title,
              subject: subject.trim() || null,
              message: message.trim() || null,
              ...(eligibility.targetRole ? { targetRoleKey: eligibility.targetRole.roleKey } : {}),
              deliveryMode,
              requireEmailOtp,
              allowDelegation,
              expiresAt: expiresAtIso,
              sourceKind,
              aiChecked: vyAiChecked,
              idempotencyKey: crypto.randomUUID(),
              confirmedCount: validation.validRecipients.length,
              recipients: validation.validRecipients,
            };
      pendingCreateRef.current = { fingerprint: draftFingerprint, payload };

      if (launchSeq !== launchSessionSeqRef.current) return;
      const created = await createMutation.mutateAsync(payload);
      if (launchSeq !== launchSessionSeqRef.current) return;
      pendingCreateRef.current = null;
      stepUpTokenRef.current += 1;
      setStepUpToken(null);
      toast(t('createdToast'));
      onBatchCreated(created.bulkSendId);
    } catch (error) {
      if (launchSeq !== launchSessionSeqRef.current) return;
      if (isStepUpRequired(error)) {
        const nextToken = ++stepUpTokenRef.current;
        setStepUpToken(nextToken);
        return;
      }
      if (isRpcErrorCode(error, 'SIGN_TEMPLATE_VERSION_MISMATCH')) {
        handleTemplateVersionChanged();
        return;
      }
      stepUpTokenRef.current += 1;
      setStepUpToken(null);
      setSubmitError(errorMessage(error));
    } finally {
      if (launchSeq === launchSessionSeqRef.current) {
        launchInFlightRef.current = false;
        setIsLaunching(false);
      }
    }
  };

  const hasNameMapping = sourceMode !== 'file' || columnMapping.includes('name');
  const canProceedStep1 = Boolean(templateDetail && eligibility?.eligible);
  const canProceedStep2 =
    (sourceMode !== 'file' || !isParsingFile) &&
    activeDraftRows.length >= 1 &&
    activeDraftRows.length <= SIGN_BULK_MAX_RECIPIENTS;
  const canProceedStep3 =
    hasNameMapping &&
    !createPayloadTooLarge &&
    validation.totalRows > 0 &&
    validation.invalidRows === 0 &&
    validation.validRows > 0;
  const canProceedStep4 =
    Boolean(batchTitle.trim()) &&
    confirmed &&
    !createPayloadTooLarge &&
    validation.invalidRows === 0 &&
    validation.validRows > 0;

  const maxReachableStep: WizardStep = !canProceedStep1
    ? 1
    : !canProceedStep2
      ? 2
      : !canProceedStep3
        ? 3
        : !canProceedStep4
          ? 4
          : 5;

  const stepItems: ReadonlyArray<{ id: WizardStep; label: string }> = [
    { id: 1, label: t('steps.template') },
    { id: 2, label: t('steps.source') },
    { id: 3, label: t('steps.mapping') },
    { id: 4, label: t('steps.review') },
    { id: 5, label: t('steps.launch') },
  ];

  const issueLabel = (code: string, field: string | null, detail?: string): string => {
    switch (code) {
      case 'missing_name':
        return t('rowIssueLabels.missing_name');
      case 'missing_email':
        return t('rowIssueLabels.missing_email');
      case 'invalid_email':
        return t('rowIssueLabels.invalid_email');
      case 'duplicate_email':
        return t('rowIssueLabels.duplicate_email');
      case 'invalid_phone':
        return detail === 'Phone exceeds 40 characters'
          ? t('rowIssueLabels.phone_too_long')
          : t('rowIssueLabels.invalid_phone');
      case 'missing_merge_var':
        return t('rowIssueLabels.missing_merge_var', { field: field ?? '' });
      case 'unknown_merge_var':
        return t('rowIssueLabels.unknown_merge_var');
      case 'merge_var_too_long':
        return t('rowIssueLabels.merge_var_too_long');
      case 'tag_injection_stripped':
        return t('rowIssueLabels.tag_injection_stripped', { field: field ?? '' });
      default:
        return code;
    }
  };

  const formatTargetFieldLabel = (targetField: string): string => {
    const cleanTarget = targetField.startsWith('mergeValues.')
      ? targetField.slice('mergeValues.'.length)
      : targetField;
    if (cleanTarget === 'name') return t('fieldOptions.name');
    if (cleanTarget === 'email') return t('fieldOptions.email');
    if (cleanTarget === 'phone') return t('fieldOptions.phone');
    return t('fieldOptions.mergeVar', { name: `{{${cleanTarget}}}` });
  };

  const launchBusy = isLaunching || createMutation.isPending;

  const previewTotalPages = Math.max(1, Math.ceil(validation.rows.length / PREVIEW_PAGE_SIZE));
  const safePreviewPage = Math.min(previewPage, previewTotalPages - 1);
  const previewStartIdx = safePreviewPage * PREVIEW_PAGE_SIZE;
  const pagedValidationRows = useMemo(
    () => validation.rows.slice(previewStartIdx, previewStartIdx + PREVIEW_PAGE_SIZE),
    [validation.rows, previewStartIdx],
  );

  return (
    <Card className="overflow-hidden" data-testid="sign-bulk-wizard">
      <CardHeader className="space-y-3 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">{t('wizardHeading')}</CardTitle>
          <span className="text-xs font-medium text-muted-foreground tabular-nums" aria-live="polite">
            {t('stepShort', { step: String(step) })}
          </span>
        </div>

        <Stepper
          ariaLabel={t('stepProgressLabel')}
          completedLabel={t('statuses.completed')}
          currentStep={step - 1}
          steps={stepItems.map((item) => ({
            id: String(item.id),
            label: item.label,
            disabled: item.id > maxReachableStep || launchBusy,
          }))}
          onStepClick={(stepIndex) => {
            const nextStep = (stepIndex + 1) as WizardStep;
            if (nextStep <= maxReachableStep && !launchBusy) {
              setStep(nextStep);
            }
          }}
          data-testid="sign-bulk-stepper"
        />
      </CardHeader>

      <CardContent className="space-y-4">
        {step === 1 ? (
          <div className="space-y-4" data-testid="sign-bulk-step-1">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">{t('step1Title')}</h2>
              <p className="text-sm text-muted-foreground">{t('step1Hint')}</p>
            </div>

            {templatesLoading ? <ListSkeleton rows={3} /> : null}
            {templatesError ? (
              <LoadError error={templatesError} refetch={onRetryTemplates} isFetching={templatesLoading} />
            ) : null}

            {!templatesLoading && !templatesError && templates.length === 0 ? (
              <Empty title={t('noTemplatesTitle')} hint={t('noTemplatesHint')} compact />
            ) : null}

            {templates.length > 0 ? (
              <div className="space-y-1.5">
                <Label htmlFor="sign-bulk-template-select">{t('templateSelectLabel')}</Label>
                <NativeSelect
                  id="sign-bulk-template-select"
                  className="min-h-11"
                  value={selectedTemplateId}
                  onChange={(e) => {
                    initializedTplRef.current = null;
                    onSelectTemplateId(e.target.value);
                  }}
                  data-testid="sign-bulk-template-select"
                >
                  <NativeSelectOption value="">{t('templateSelectPlaceholder')}</NativeSelectOption>
                  {templates.map((tpl) => (
                    <NativeSelectOption key={tpl.id} value={tpl.id}>
                      {tpl.title}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            ) : null}

            {selectedTemplateId && templateDetailLoading ? <ListSkeleton rows={2} /> : null}
            {selectedTemplateId && templateDetailError ? (
              <LoadError
                error={templateDetailError}
                refetch={onRetryTemplateDetail}
                isFetching={templateDetailLoading}
              />
            ) : null}

            {templateDetail && eligibility ? (
              <div className="space-y-2 border-t border-border pt-3 text-sm" data-testid="sign-bulk-template-eligibility">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">{templateDetail.template.title}</span>
                  <Badge variant={eligibility.eligible ? 'success' : 'destructive'}>
                    {eligibility.eligible ? t('eligibleBadge') : t('ineligibleBadge')}
                  </Badge>
                </div>
                {eligibility.eligible && eligibility.targetRole ? (
                  <p className="text-xs text-muted-foreground">
                    {t('targetRoleSummary', {
                      role: eligibility.targetRole.roleLabel,
                      key: eligibility.targetRole.roleKey,
                    })}
                  </p>
                ) : (
                  <p className="text-xs text-destructive" role="alert">
                    {t(`ineligibleReasons.${eligibility.reason as Exclude<typeof eligibility.reason, 'ok'>}`)}
                  </p>
                )}
                {eligibility.mergeVariables.length > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t('mergeVarsSummary', {
                      vars: eligibility.mergeVariables.map((v) => `{{${v}}}`).join(', '),
                    })}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {step === 2 ? (
          <div className="space-y-4" data-testid="sign-bulk-step-2">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">{t('step2Title')}</h2>
              <p className="text-sm text-muted-foreground">{t('step2Hint')}</p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label={t('step2Title')}>
                <Button
                  type="button"
                  role="tab"
                  aria-selected={sourceMode === 'file'}
                  variant={sourceMode === 'file' ? 'default' : 'outline'}
                  className="min-h-11"
                  onClick={() => {
                    setLastCleanSummary(null);
                    setSourceMode('file');
                  }}
                  data-testid="sign-bulk-source-tab-file"
                >
                  {t('sourceTabFile')}
                </Button>
                <Button
                  type="button"
                  role="tab"
                  aria-selected={sourceMode === 'crm'}
                  variant={sourceMode === 'crm' ? 'default' : 'outline'}
                  className="min-h-11"
                  onClick={() => {
                    if (isParsingFile) {
                      fileReadSeqRef.current += 1;
                      setIsParsingFile(false);
                    }
                    setLastCleanSummary(null);
                    setSourceMode('crm');
                  }}
                  data-testid="sign-bulk-source-tab-crm"
                >
                  {t('sourceTabCrm')}
                </Button>
                <Button
                  type="button"
                  role="tab"
                  aria-selected={sourceMode === 'team'}
                  variant={sourceMode === 'team' ? 'default' : 'outline'}
                  className="min-h-11"
                  onClick={() => {
                    if (isParsingFile) {
                      fileReadSeqRef.current += 1;
                      setIsParsingFile(false);
                    }
                    setLastCleanSummary(null);
                    setSourceMode('team');
                  }}
                  data-testid="sign-bulk-source-tab-team"
                >
                  {t('sourceTabTeam')}
                </Button>
              </div>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={handleDownloadSample}
                data-testid="sign-bulk-download-sample-btn"
              >
                {t('downloadSampleButton')}
              </Button>
            </div>

            {sourceMode === 'file' ? (
              <div className="space-y-3 border-t border-border pt-4">
                <Label htmlFor="sign-bulk-file-input">{t('fileInputLabel')}</Label>
                <input
                  id="sign-bulk-file-input"
                  type="file"
                  accept=".csv,.tsv,.xlsx,text/csv,text/tab-separated-values,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  className="block min-h-11 w-full text-sm text-muted-foreground file:mr-3 file:min-h-11 file:rounded-md file:border file:border-border file:bg-muted file:px-3 file:py-2 file:text-xs file:font-medium file:text-foreground"
                  onChange={(e) => void handleFilePicked(e.target.files?.[0] ?? null)}
                  data-testid="sign-bulk-file-input"
                />
                {isParsingFile ? (
                  <p className="text-xs text-muted-foreground" aria-live="polite" data-testid="sign-bulk-file-parsing">
                    {t('fileParsingNotice')}
                  </p>
                ) : null}
                {fileError ? (
                  <ErrorText>
                    <span role="alert">{fileError}</span>
                  </ErrorText>
                ) : null}
                {parsedFile ? (
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-foreground" aria-live="polite" data-testid="sign-bulk-file-loaded">
                      {t('selectedFileInfo', {
                        name: parsedFile.name,
                        rows: String(parsedFile.table.rows.length),
                        cols: String(parsedFile.table.header.length),
                      })}
                    </p>
                    {preflightReport.errorRows > 0 || preflightReport.extraWhitespaceRows > 0 ? (
                      <p className="text-xs text-muted-foreground" aria-live="polite" data-testid="sign-bulk-step2-preflight-hint">
                        {preflightT('step2PreviewHint', {
                          errors: String(preflightReport.errorRows),
                          duplicates: String(preflightReport.duplicateEmailRows),
                          whitespace: String(preflightReport.extraWhitespaceRows),
                        })}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : sourceMode === 'crm' ? (
              <div className="space-y-3 border-t border-border pt-4" data-testid="sign-bulk-crm-picker">
                {!crmEnabled ? (
                  <Alert>
                    <AlertDescription>{t('crmDisabledHint')}</AlertDescription>
                  </Alert>
                ) : crmContactsQuery.isLoading ? (
                  <ListSkeleton rows={3} />
                ) : crmContactsQuery.isError ? (
                  <LoadError
                    error={crmContactsQuery.error}
                    refetch={() => void crmContactsQuery.refetch()}
                    isFetching={crmContactsQuery.isFetching}
                  />
                ) : crmContacts.length === 0 && crmSearch.trim() === '' ? (
                  <p className="text-sm text-muted-foreground">{t('crmEmptyHint')}</p>
                ) : (
                  <>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
                      <div className="w-full space-y-1 sm:max-w-xs">
                        <Label htmlFor="sign-bulk-crm-search">{t('crmSearchLabel')}</Label>
                        <Input
                          id="sign-bulk-crm-search"
                          className="min-h-11"
                          value={crmSearch}
                          placeholder={t('crmSearchPlaceholder')}
                          onChange={(e) => setCrmSearch(e.target.value)}
                          data-testid="sign-bulk-crm-search"
                        />
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {filteredCrmContacts.length > 0 ? (
                          <Button
                            type="button"
                            variant="outline"
                            className="min-h-11"
                            onClick={handleSelectAllVisibleCrm}
                            data-testid="sign-bulk-crm-select-all"
                          >
                            {t('crmSelectAllVisible', { count: String(filteredCrmContacts.length) })}
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          variant="ghost"
                          className="min-h-11"
                          onClick={() => {
                            setLastCleanSummary(null);
                            setSelectedCrmIds([]);
                            setSelectedCrmContactsMap({});
                            setCrmTrimmedIds([]);
                          }}
                          data-testid="sign-bulk-crm-clear"
                        >
                          {t('crmClearSelection')}
                        </Button>
                      </div>
                    </div>

                    <p className="text-xs text-muted-foreground" aria-live="polite">
                      {t('crmSelectedCount', { count: String(selectedCrmIds.length) })}
                    </p>
                    {mergeVariables.length > 0 ? (
                      <p className="text-xs text-muted-foreground">{t('crmMergeHint')}</p>
                    ) : null}

                    {filteredCrmContacts.length === 0 ? (
                      <p className="text-sm text-muted-foreground">{t('crmEmptyHint')}</p>
                    ) : (
                      <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
                        {filteredCrmContacts.map((contact) => {
                          const isChecked = selectedCrmIds.includes(contact.id);
                          const boxId = `sign-bulk-crm-${contact.id}`;
                          return (
                            <label
                              key={contact.id}
                              htmlFor={boxId}
                              className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-sm hover:bg-muted/30"
                            >
                              <span className="flex min-w-0 items-center gap-3">
                                <Checkbox
                                  id={boxId}
                                  checked={isChecked}
                                  onCheckedChange={() => toggleCrmContact(contact)}
                                  data-testid={`sign-bulk-crm-checkbox-${contact.id}`}
                                />
                                <span className="min-w-0 truncate font-medium text-foreground">{contact.name}</span>
                              </span>
                              <span className="shrink-0 text-xs text-muted-foreground">
                                {contact.email || t('crmNoEmailNote')}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}

                    {crmContactsQuery.hasNextPage ? (
                      <div>
                        <Button
                          type="button"
                          variant="outline"
                          className="min-h-11"
                          loading={crmContactsQuery.isFetchingNextPage}
                          disabled={crmContactsQuery.isFetchingNextPage}
                          onClick={() => void crmContactsQuery.fetchNextPage()}
                          data-testid="sign-bulk-crm-load-more"
                        >
                          {t('crmLoadMoreButton')}
                        </Button>
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            ) : (
              <SignBulkTeamPicker
                members={teamMembers}
                loading={propTeamMembers === undefined && orgMembersQuery.isLoading}
                error={propTeamMembers === undefined ? orgMembersQuery.error : null}
                isFetching={propTeamMembers === undefined && orgMembersQuery.isFetching}
                onRetry={() => void orgMembersQuery.refetch()}
                skippedDuplicateEmails={normalizedTeamRoster.skippedDuplicateEmails}
                selectedIds={selectedTeamIds}
                roleFilter={teamRoleFilter}
                onRoleFilterChange={setTeamRoleFilter}
                search={teamSearch}
                onSearchChange={setTeamSearch}
                onSelectAllActive={() => applyTeamSelection('select_all_active')}
                onSelectFiltered={() => applyTeamSelection('select_filtered')}
                onClearSelection={() => applyTeamSelection('clear_all')}
                onToggleMember={(userId) => applyTeamSelection('toggle', userId)}
                capHit={teamCapHit}
                hasMergeVariables={mergeVariables.length > 0}
              />
            )}
          </div>
        ) : null}

        {step === 3 ? (
          <div className="space-y-4" data-testid="sign-bulk-step-3">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">{t('step3Title')}</h2>
              <p className="text-sm text-muted-foreground">{t('step3Hint')}</p>
            </div>

            <div className="grid grid-cols-1 gap-3 border-t border-border pt-4 sm:grid-cols-2 sm:items-end">
              <div className="space-y-1">
                <Label htmlFor="sign-bulk-delivery-mode">{t('deliveryModeLabel')}</Label>
                <NativeSelect
                  id="sign-bulk-delivery-mode"
                  className="min-h-11"
                  value={deliveryMode}
                  onChange={(e) => {
                    setLastCleanSummary(null);
                    setDeliveryMode(e.target.value as SignDeliveryMode);
                  }}
                  data-testid="sign-bulk-delivery-mode-select"
                >
                  <NativeSelectOption value="email">{t('deliveryModeEmail')}</NativeSelectOption>
                  <NativeSelectOption value="link">{t('deliveryModeLink')}</NativeSelectOption>
                </NativeSelect>
              </div>
              <label htmlFor="sign-bulk-require-otp" className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                <Checkbox
                  id="sign-bulk-require-otp"
                  checked={requireEmailOtp}
                  onCheckedChange={(checked) => {
                    setLastCleanSummary(null);
                    setRequireEmailOtp(checked === true);
                  }}
                />
                <span>{t('requireOtpLabel')}</span>
              </label>
            </div>

            {sourceMode === 'file' && parsedFile ? (
              <div className="space-y-3 border-t border-border pt-4">
                <h3 className="text-sm font-semibold text-foreground">{t('columnMappingHeading')}</h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {parsedFile.table.header.map((colHeader, idx) => {
                    const selectId = `sign-bulk-map-col-${idx}`;
                    const current = columnMapping[idx] ?? '';
                    return (
                      <div key={`${colHeader}-${idx}`} className="space-y-1">
                        <Label htmlFor={selectId} className="truncate text-xs">
                          {colHeader || `#${idx + 1}`}
                        </Label>
                        <NativeSelect
                          id={selectId}
                          className="min-h-11"
                          value={current}
                          onChange={(e) => {
                            const val = e.target.value as BulkTargetField | '';
                            setLastCleanSummary(null);
                            setColumnMapping((prev) => {
                              const next = [...prev];
                              if (val) {
                                for (let i = 0; i < next.length; i += 1) {
                                  if (i !== idx && next[i] === val) next[i] = null;
                                }
                              }
                              next[idx] = val || null;
                              return next;
                            });
                          }}
                          data-testid={`sign-bulk-map-select-${idx}`}
                        >
                          <NativeSelectOption value="">{t('skipColumnOption')}</NativeSelectOption>
                          <NativeSelectOption value="name">{t('fieldOptions.name')}</NativeSelectOption>
                          <NativeSelectOption value="email">{t('fieldOptions.email')}</NativeSelectOption>
                          <NativeSelectOption value="phone">{t('fieldOptions.phone')}</NativeSelectOption>
                          {mergeVariables.map((v) => (
                            <NativeSelectOption key={v} value={`var:${v}`}>
                              {t('fieldOptions.mergeVar', { name: `{{${v}}}` })}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    );
                  })}
                </div>
                {!hasNameMapping ? (
                  <ErrorText>
                    <span role="alert">{t('mappingRequiredNameError')}</span>
                  </ErrorText>
                ) : null}
              </div>
            ) : null}

            <SignBulkPreflightPanel
              report={preflightReport}
              onAutoClean={handlePreflightAutoClean}
              onDownloadErrorCsv={handleDownloadPreflightErrorsCsv}
              lastCleanSummary={lastCleanSummary}
            />

            <div className="space-y-3 border-t border-border pt-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="space-y-1">
                  <p className="text-sm font-medium text-foreground" aria-live="polite">
                    {t('deterministicSummary', {
                      valid: String(validation.validRows),
                      total: String(validation.totalRows),
                      invalid: String(validation.invalidRows),
                    })}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    <Badge variant="success">{t('statsValid', { count: String(validation.validRows) })}</Badge>
                    {validation.invalidRows > 0 ? (
                      <Badge variant="destructive">{t('statsInvalid', { count: String(validation.invalidRows) })}</Badge>
                    ) : null}
                    {validation.duplicateEmailCount > 0 ? (
                      <Badge variant="outline">{t('statsDuplicateEmail', { count: String(validation.duplicateEmailCount) })}</Badge>
                    ) : null}
                    {validation.missingEmailCount > 0 ? (
                      <Badge variant="outline">{t('statsMissingEmail', { count: String(validation.missingEmailCount) })}</Badge>
                    ) : null}
                    {validation.invalidEmailCount > 0 ? (
                      <Badge variant="outline">{t('statsInvalidEmail', { count: String(validation.invalidEmailCount) })}</Badge>
                    ) : null}
                    {validation.missingNameCount > 0 ? (
                      <Badge variant="outline">{t('statsMissingName', { count: String(validation.missingNameCount) })}</Badge>
                    ) : null}
                    {validation.missingMergeVarCount > 0 ? (
                      <Badge variant="outline">{t('statsMissingMergeVar', { count: String(validation.missingMergeVarCount) })}</Badge>
                    ) : null}
                    {validation.tagInjectionSanitizedCount > 0 ? (
                      <Badge variant="warning">{t('statsTagSanitized', { count: String(validation.tagInjectionSanitizedCount) })}</Badge>
                    ) : null}
                  </div>
                </div>

                <div className="space-y-1 sm:text-right">
                  <Button
                    type="button"
                    variant="outline"
                    className={
                      vyButtonDisabled
                        ? 'min-h-11 gap-1.5 cursor-not-allowed opacity-60'
                        : 'min-h-11 gap-1.5'
                    }
                    disabled={checkListMutation.isPending || activeDraftRows.length === 0}
                    aria-disabled={vyButtonDisabled ? 'true' : undefined}
                    aria-describedby={vyDisabledReason ? 'sign-bulk-vy-disabled-reason' : undefined}
                    title={vyDisabledReason ?? undefined}
                    loading={checkListMutation.isPending}
                    onClick={() => {
                      if (vyDisabledReason) {
                        toast(vyDisabledReason);
                        return;
                      }
                      void handleRunVyCheck();
                    }}
                    data-testid="sign-bulk-vy-check-btn"
                  >
                    <NavIcon name="appAi" className="text-proposal" />
                    <span>{checkListMutation.isPending ? t('vyCheckingButton') : t('vyCheckButton')}</span>
                  </Button>
                  {vyDisabledReason ? (
                    <p
                      id="sign-bulk-vy-disabled-reason"
                      className="text-xs text-muted-foreground"
                      data-testid="sign-bulk-vy-disabled-reason"
                    >
                      {vyDisabledReason}
                    </p>
                  ) : null}
                </div>
              </div>

              {createPayloadTooLarge ? (
                <ErrorText>
                  <span role="alert">{t('payloadTooLargeError')}</span>
                </ErrorText>
              ) : null}

              {vyCheckResult && !vyCheckDismissed ? (() => {
                const proposalBody = (
                  <>
                    {vyCheckResult.ai === 'used' ? (
                      <CoworkerAttribution coworker="gm" title={t('vyProposalTitle')} badgeLabel={t('vyProposalBadge')} tag="ai" />
                    ) : (
                      <p className="text-xs font-semibold text-foreground">{t('deterministicCheckResultTitle')}</p>
                    )}
                    {vyCheckResult.summaryText ? (
                      <p className="text-xs text-foreground">{vyCheckResult.summaryText}</p>
                    ) : null}
                    {sourceMode === 'file' && parsedFile && vyCheckResult.headerMappings.length > 0 ? (
                      <div className="space-y-1">
                        <p className="text-xs font-medium text-foreground">{t('vyProposedMappingsLabel')}</p>
                        <ul className="space-y-1 text-xs text-muted-foreground" data-testid="sign-bulk-vy-mapping-list">
                          {vyCheckResult.headerMappings.map((m, idx) => (
                            <li key={`${m.header}-${idx}`} className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-foreground">{m.header}</span>
                              <span>-&gt;</span>
                              <span>{formatTargetFieldLabel(m.targetField)}</span>
                              <Badge variant="outline">
                                {m.proposedByAi ? t('vyMappingSourceAi') : t('vyMappingSourceRule')}
                              </Badge>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {vyCheckResult.warnings.length > 0 ? (
                      <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                        {vyCheckResult.warnings.map((w, idx) => (
                          <li key={idx}>{w}</li>
                        ))}
                      </ul>
                    ) : null}
                    <div className="flex flex-wrap gap-2">
                      {sourceMode === 'file' && parsedFile && vyCheckResult.headerMappings.length > 0 ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="min-h-11"
                          onClick={handleApplyVySuggestions}
                          data-testid="sign-bulk-vy-apply-btn"
                        >
                          {t('vyApplySuggestionsButton')}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11"
                        onClick={() => setVyCheckDismissed(true)}
                        data-testid="sign-bulk-vy-dismiss-btn"
                      >
                        {t('vyDismissSuggestionsButton')}
                      </Button>
                    </div>
                  </>
                );
                return vyCheckResult.ai === 'used' ? (
                  <ProposalSurface proposed className="space-y-2.5 rounded-lg p-3" data-testid="sign-bulk-vy-proposal">
                    {proposalBody}
                  </ProposalSurface>
                ) : (
                  <div className="space-y-2.5 rounded-lg border border-border bg-card p-3" data-testid="sign-bulk-deterministic-proposal">
                    {proposalBody}
                  </div>
                );
              })() : null}
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  {t('previewRowsHeading', { count: String(validation.rows.length) })}
                </h3>
                {validation.rows.length > PREVIEW_PAGE_SIZE ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {t('previewPageRange', {
                        from: String(previewStartIdx + 1),
                        to: String(Math.min(previewStartIdx + PREVIEW_PAGE_SIZE, validation.rows.length)),
                        total: String(validation.rows.length),
                      })}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11"
                      disabled={safePreviewPage === 0}
                      onClick={() => setPreviewPage((p) => Math.max(0, p - 1))}
                      data-testid="sign-bulk-preview-prev-page"
                    >
                      {t('previewPrevPage')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11"
                      disabled={safePreviewPage >= previewTotalPages - 1}
                      onClick={() => setPreviewPage((p) => Math.min(previewTotalPages - 1, p + 1))}
                      data-testid="sign-bulk-preview-next-page"
                    >
                      {t('previewNextPage')}
                    </Button>
                  </div>
                ) : null}
              </div>
              <DataTable
                head={[
                  t('colRow'),
                  t('colName'),
                  t('colEmail'),
                  t('colPhone'),
                  ...(mergeVariables.length > 0 ? [t('colMergeValues')] : []),
                  t('colCheckStatus'),
                ]}
                stacked
              >
                {pagedValidationRows.map((row) => (
                  <TableRow key={row.rowIndex} data-testid={`sign-bulk-preview-row-${row.rowIndex}`}>
                    <TableCell data-label={t('colRow')} className="tabular-nums text-xs">
                      {row.rowIndex}
                    </TableCell>
                    <TableCell data-label={t('colName')} className="text-sm font-medium text-foreground">
                      {row.sanitizedName || '-'}
                    </TableCell>
                    <TableCell data-label={t('colEmail')} className="text-sm">
                      {row.sanitizedEmail || '-'}
                    </TableCell>
                    <TableCell data-label={t('colPhone')} className="text-sm">
                      {row.sanitizedPhone || '-'}
                    </TableCell>
                    {mergeVariables.length > 0 ? (
                      <TableCell data-label={t('colMergeValues')} className="space-y-1 text-xs">
                        {sourceMode === 'crm' && row.crmPartyId ? (
                          <div className="grid grid-cols-1 gap-1.5">
                            {mergeVariables.map((v) => (
                              <Input
                                key={v}
                                className="min-h-11 text-xs"
                                aria-label={`${row.sanitizedName} - ${v}`}
                                placeholder={v}
                                value={crmMergeOverrides[row.crmPartyId!]?.[v] ?? ''}
                                onChange={(e) => {
                                  const partyId = row.crmPartyId!;
                                  const val = e.target.value;
                                  setLastCleanSummary(null);
                                  setCrmMergeOverrides((prev) => ({
                                    ...prev,
                                    [partyId]: {
                                      ...prev[partyId],
                                      [v]: val,
                                    },
                                  }));
                                }}
                              />
                            ))}
                          </div>
                        ) : sourceMode === 'team' && selectedTeamUserIdByRowIndex.has(row.rowIndex) ? (
                          <div className="grid grid-cols-1 gap-1.5">
                            {mergeVariables.map((v) => {
                              const teamUserId = selectedTeamUserIdByRowIndex.get(row.rowIndex)!;
                              return (
                                <Input
                                  key={v}
                                  className="min-h-11 text-xs"
                                  aria-label={`${row.sanitizedName} - ${v}`}
                                  placeholder={v}
                                  value={teamMergeOverrides[teamUserId]?.[v] ?? ''}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setLastCleanSummary(null);
                                    setTeamMergeOverrides((prev) => ({
                                      ...prev,
                                      [teamUserId]: {
                                        ...prev[teamUserId],
                                        [v]: val,
                                      },
                                    }));
                                  }}
                                />
                              );
                            })}
                          </div>
                        ) : (
                          mergeVariables.map((v) => (
                            <div key={v} className="truncate text-muted-foreground">
                              <span className="font-mono">{v}:</span> {row.sanitizedMergeValues[v] ?? '-'}
                            </div>
                          ))
                        )}
                      </TableCell>
                    ) : null}
                    <TableCell data-label={t('colCheckStatus')} className="space-y-1 text-xs">
                      <Badge
                        variant={
                          !row.isValid ? 'destructive' : row.warnings.length > 0 ? 'warning' : 'success'
                        }
                      >
                        {!row.isValid
                          ? t('rowStatusError')
                          : row.warnings.length > 0
                            ? t('rowStatusWarning')
                            : t('rowStatusValid')}
                      </Badge>
                      {[...row.errors, ...row.warnings].map((issue, idx) => (
                        <p
                          key={`${issue.code}-${idx}`}
                          className={
                            row.errors.includes(issue) ? 'text-destructive' : 'text-warning'
                          }
                        >
                          {issueLabel(issue.code, issue.field, issue.detail)}
                        </p>
                      ))}
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            </div>
          </div>
        ) : null}

        {step === 4 ? (
          <div className="space-y-4" data-testid="sign-bulk-step-4">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">{t('step4Title')}</h2>
              <p className="text-sm text-muted-foreground">{t('step4Hint')}</p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="sign-bulk-batch-title">{t('batchTitleLabel')}</Label>
                <Input
                  id="sign-bulk-batch-title"
                  className="min-h-11"
                  maxLength={300}
                  value={batchTitle}
                  onChange={(e) => setBatchTitle(e.target.value)}
                  data-testid="sign-bulk-batch-title-input"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="sign-bulk-delivery-mode">{t('deliveryModeLabel')}</Label>
                <NativeSelect
                  id="sign-bulk-delivery-mode"
                  className="min-h-11"
                  value={deliveryMode}
                  onChange={(e) => {
                    setLastCleanSummary(null);
                    setDeliveryMode(e.target.value as SignDeliveryMode);
                  }}
                  data-testid="sign-bulk-delivery-mode-select"
                >
                  <NativeSelectOption value="email">{t('deliveryModeEmail')}</NativeSelectOption>
                  <NativeSelectOption value="link">{t('deliveryModeLink')}</NativeSelectOption>
                </NativeSelect>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="sign-bulk-subject">{t('subjectLabel')}</Label>
                <Input
                  id="sign-bulk-subject"
                  className="min-h-11"
                  maxLength={300}
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="sign-bulk-expires-days">{t('expiresInDaysLabel')}</Label>
                <Input
                  id="sign-bulk-expires-days"
                  type="number"
                  min={1}
                  max={SIGN_BULK_MAX_EXPIRES_DAYS}
                  className="min-h-11"
                  value={expiresInDays}
                  onChange={(e) => setExpiresInDays(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="sign-bulk-message">{t('messageLabel')}</Label>
              <Textarea
                id="sign-bulk-message"
                rows={2}
                maxLength={5000}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
              />
            </div>

            <VyInviteComposer
              docTitle={batchTitle.trim() || templateDetail?.template.title}
              recipientRoleLabel={eligibility?.targetRole?.roleLabel}
              showReminderToggle={false}
              triggerTestId="sign-bulk-vy-invite-btn"
              testIdPrefix="sign-bulk-vy-invite"
              onApply={({ subject: nextSubject, message: nextMessage }) => {
                setSubject(nextSubject);
                setMessage(nextMessage);
              }}
            />

            <div className="space-y-2">
              <label htmlFor="sign-bulk-require-otp" className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                <Checkbox
                  id="sign-bulk-require-otp"
                  checked={requireEmailOtp}
                  onCheckedChange={(checked) => {
                    setLastCleanSummary(null);
                    setRequireEmailOtp(checked === true);
                  }}
                />
                <span>{t('requireOtpLabel')}</span>
              </label>

              <label htmlFor="sign-bulk-allow-delegation" className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                <Checkbox
                  id="sign-bulk-allow-delegation"
                  checked={allowDelegation}
                  onCheckedChange={(checked) => setAllowDelegation(checked === true)}
                />
                <span>{t('allowDelegationLabel')}</span>
              </label>
            </div>

            {validation.invalidRows > 0 ? (
              <ErrorText>
                <span role="alert">
                  {t('deterministicSummary', {
                    valid: String(validation.validRows),
                    total: String(validation.totalRows),
                    invalid: String(validation.invalidRows),
                  })}
                </span>
              </ErrorText>
            ) : null}

            {validation.validRows > SIGN_BULK_MFA_THRESHOLD ? (
              <Alert data-testid="sign-bulk-mfa-warning">
                <AlertDescription>
                  {t('mfaThresholdWarning', { count: String(validation.validRows) })}
                </AlertDescription>
              </Alert>
            ) : null}

            {createPayloadTooLarge ? (
              <ErrorText>
                <span role="alert">{t('payloadTooLargeError')}</span>
              </ErrorText>
            ) : null}

            <label
              htmlFor="sign-bulk-confirm-checkbox"
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-border bg-muted/20 p-3 text-sm font-medium text-foreground"
            >
              <Checkbox
                id="sign-bulk-confirm-checkbox"
                checked={confirmed}
                onCheckedChange={(checked) => setConfirmedFingerprint(checked === true ? draftFingerprint : null)}
                data-testid="sign-bulk-confirm-checkbox"
              />
              <span>
                {t('confirmCheckboxLabel', {
                  count: String(validation.validRows),
                  template: templateDetail?.template.title ?? '',
                })}
              </span>
            </label>
          </div>
        ) : null}

        {step === 5 ? (
          <div className="space-y-4" data-testid="sign-bulk-step-5">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">{t('step5Title')}</h2>
              <p className="text-sm text-muted-foreground">{t('step5Hint')}</p>
            </div>

            <div className="space-y-1.5 border-t border-border pt-3 text-sm">
              <p className="font-medium text-foreground">{batchTitle}</p>
              <p className="text-xs text-muted-foreground">
                {t('batchSummaryTemplate', { template: templateDetail?.template.title ?? '' })}
              </p>
              <p className="text-xs text-muted-foreground">
                {t('batchSummaryChannel', {
                  channel: deliveryMode === 'email' ? t('deliveryModeEmail') : t('deliveryModeLink'),
                  total: String(validation.validRecipients.length),
                })}
              </p>
            </div>

            {createPayloadTooLarge ? (
              <ErrorText>
                <span role="alert">{t('payloadTooLargeError')}</span>
              </ErrorText>
            ) : null}

            {submitError ? (
              <ErrorText>
                <span role="alert">{submitError}</span>
              </ErrorText>
            ) : null}

            {stepUpToken !== null ? (
              <div data-testid="sign-bulk-step-up-prompt">
                <StepUpPrompt
                  key={stepUpToken}
                  action={t('stepUpAction', { count: String(validation.validRecipients.length) })}
                  onVerified={() => {
                    if (stepUpTokenRef.current !== stepUpToken) return;
                    setStepUpToken(null);
                    void handleLaunchBatch();
                  }}
                  onCancel={() => {
                    stepUpTokenRef.current += 1;
                    setStepUpToken(null);
                    pendingCreateRef.current = null;
                  }}
                />
              </div>
            ) : null}

            <Button
              type="button"
              className="min-h-11"
              loading={launchBusy}
              disabled={!canProceedStep4 || launchBusy}
              onClick={() => void handleLaunchBatch()}
              data-testid="sign-bulk-launch-btn"
            >
              {launchBusy
                ? t('launchingButton')
                : t('launchButton', { count: String(validation.validRecipients.length) })}
            </Button>
          </div>
        ) : null}

      </CardContent>

      <StickyActionBar
        placement="card-footer"
        status={t('stepShort', { step: String(step) })}
        data-testid="sign-bulk-wizard-footer"
        actions={
          <>
            {step > 1 ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11 sm:min-h-9"
                disabled={launchBusy}
                onClick={() => {
                  setStep((prev) => (prev > 1 ? ((prev - 1) as WizardStep) : 1));
                }}
                data-testid="sign-bulk-prev-btn"
              >
                {t('prevButton')}
              </Button>
            ) : null}
            {onCancel ? (
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 sm:min-h-9"
                disabled={launchBusy}
                onClick={onCancel}
                data-testid="sign-bulk-cancel-wizard-btn"
              >
                {t('cancelWizardButton')}
              </Button>
            ) : null}
            {step < 5 ? (
              <Button
                type="button"
                className="min-h-11 sm:min-h-9"
                disabled={
                  (step === 1 && !canProceedStep1) ||
                  (step === 2 && !canProceedStep2) ||
                  (step === 3 && !canProceedStep3) ||
                  (step === 4 && !canProceedStep4)
                }
                onClick={() => setStep((prev) => (prev < 5 ? ((prev + 1) as WizardStep) : 5))}
                data-testid="sign-bulk-next-btn"
              >
                {t('nextButton')}
              </Button>
            ) : null}
          </>
        }
      />
    </Card>
  );
}
