// SPDX-License-Identifier: AGPL-3.0-only
// Circular 103/2014/TT-BTC Foreign Contractor Tax (Form 01/NTNN) screen (/$slug/accounting/fct; issue #8574 FCT-2).
// Works 100% with AI off; with AI on, Ly suggests Circular 103 categories & NET/GROSS mode in-screen via the AI budget
// meter (never conversational, never writes directly to DB or ledger). Human accountants confirm drafts and R3 postings.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { money } from '@ludy/l10n-vn';
import {
  FCT_CONTRACT_MODE_VALUES,
  FCT_SERVICE_CATEGORY_VALUES,
  vietnamToday,
  type FctAssessmentViewContract,
  type FctCandidateDocumentContract,
  type FctContractModeContract,
  type FctServiceCategoryContract,
  type FctSuggestionItem,
  type TaxFilingReceiptParseOut,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { DateInput } from '../components/date-input.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import {
  GntReceiptAutoPrefill,
  buildGntPrefillPatch,
  resetUnmodifiedGntField,
} from '../components/tax-receipt-gnt-prefill.tsx';
import {
  CardSkeleton,
  DataTable,
  Empty,
  ErrorText,
  LoadError,
  MoneyText,
  Notice,
  PageCanvas,
  PageHeader,
  TableSkeleton,
} from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiFetch, client, errorMessage, getCurrentOrg, orpc, queryClient, uploadFiles } from '../lib/api.ts';
import {
  FCT_RATE_SPECS,
  FCT_TABS,
  defaultFctPeriod,
  fctSearch,
  formatFctPeriodKey,
  formatPercentRate,
  parseFctPeriodKey,
  parseFctSearch,
  previewFctCalculation,
  type FctTab,
} from '../lib/fct.ts';
import {
  FCT_STATUS_FILTERS,
  FCT_WORKPAPER_CSV_REVOKE_DELAY_MS,
  buildFctWorkpaperCsv,
  computeFctFilteredSubtotals,
  countFctAssessmentsByStatus,
  downloadFctWorkpaperCsv,
  fctWorkpaperCsvFilename,
  selectFctAssessments,
  type FctFilteredSubtotals,
  type FctSortOrder,
  type FctStatusFilter,
} from '../lib/fct-workpaper-csv.ts';
import { sanitizeDownloadFilename } from '../lib/save-file.ts';
import { useUrlTab } from '../lib/finance-nav-prefs.ts';
import { exportQuery, keepEntity } from '../lib/legal-entity-choice.ts';
import {
  computeFileSha256Hex,
  decodeBase64ToBlob,
  resolveReceiptContentType,
} from '../lib/month-end-hub.ts';
import { canMarkFiled } from '../lib/vat.ts';

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
const QUARTERS = [1, 2, 3, 4] as const;

interface DraftFormState {
  id?: string;
  purchaseDocumentId?: string | null;
  partyId?: string | null;
  contractorLabel?: string | null;
  contractMode: FctContractModeContract;
  serviceCategory: FctServiceCategoryContract;
  currency: string;
  foreignAmount: string;
  exchangeRate: string;
  deductibleVat: boolean;
}

const EMPTY_DRAFT_FORM: DraftFormState = {
  contractMode: 'net',
  serviceCategory: 'services_saas',
  currency: 'USD',
  foreignAmount: '',
  exchangeRate: '25000',
  deductibleVat: true,
};

function statusBadgeVariant(status: FctAssessmentViewContract['status']): 'default' | 'secondary' | 'outline' {
  if (status === 'posted') return 'default';
  if (status === 'draft') return 'secondary';
  return 'outline';
}

export function FctPage() {
  const t = useTranslations('fct');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown>;
  const search = parseFctSearch(rawSearch);
  const navigate = useNavigate();
  const entity = useChosenEntity();
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  // Fail-closed tenant isolation: never query, render, mutate, or export another org's FCT data across slug switches (#12880).
  const orgMatchesSlug = Boolean(slug) && orgQuery.data?.slug === slug;
  const orgLoadError = !orgMatchesSlug && Boolean(slug) && orgQuery.isError ? orgQuery.error : null;

  // Resolve URL ?legalEntityId= strictly against visible entities in this org; ignore unknown/unauthorized IDs silently (#14316).
  const matchedSearchEntity = search.legalEntityId
    ? entity.entities?.find((e) => e.id.toLowerCase() === search.legalEntityId)
    : undefined;
  const activeEntityId = matchedSearchEntity ? matchedSearchEntity.id : entity.legalEntityId;

  const searchInputId = useId();
  const sortSelectId = useId();
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const today = useMemo(() => vietnamToday(), []);
  const initial = useMemo(() => defaultFctPeriod(today), [today]);
  const defaultPeriodKey = useMemo(
    () => formatFctPeriodKey(initial.kind, initial.year, initial.month, initial.quarter),
    [initial],
  );
  const urlPeriod = useMemo(() => parseFctPeriodKey(search.period), [search.period]);
  const effectiveInitial = urlPeriod ?? initial;
  const [periodKind, setPeriodKind] = useState<'month' | 'quarter'>(effectiveInitial.kind);
  const [year, setYear] = useState<number>(effectiveInitial.year);
  const [month, setMonth] = useState<number>(effectiveInitial.month);
  const [quarter, setQuarter] = useState<1 | 2 | 3 | 4>(effectiveInitial.quarter);
  const [activeTab, setActiveTab] = useUrlTab(FCT_TABS, 'assessments');
  const [seenSearchTab, setSeenSearchTab] = useState<FctTab | undefined>(search.tab);
  const [localTabOverride, setLocalTabOverride] = useState<FctTab | null>(null);
  if (seenSearchTab !== search.tab) {
    setSeenSearchTab(search.tab);
    setLocalTabOverride(null);
  }

  // Sync period state synchronously when ?period= changes (including clearing to default on Back/sidebar nav) (#14316).
  const [seenSearchPeriod, setSeenSearchPeriod] = useState<string | undefined>(search.period);
  if (seenSearchPeriod !== search.period) {
    setSeenSearchPeriod(search.period);
    const next = urlPeriod ?? initial;
    setPeriodKind(next.kind);
    setYear(next.year);
    setMonth(next.month);
    setQuarter(next.quarter);
  }

  const period = useMemo(
    () => formatFctPeriodKey(periodKind, year, month, quarter),
    [periodKind, year, month, quarter],
  );
  const pendingEntity = !entity.ready && search.legalEntityId ? { legalEntityId: search.legalEntityId } : {};
  const preservedTab: FctTab = localTabOverride ?? (activeTab !== 'assessments' ? activeTab : (search.tab ?? 'assessments'));
  const handleTabChange = (next: FctTab) => {
    setLocalTabOverride(next);
    setActiveTab(next);
    void navigate({
      to: '/$slug/accounting/fct',
      params: { slug },
      search: { ...fctSearch(period, defaultPeriodKey, next), ...pendingEntity },
      replace: true,
    });
  };
  const applyPeriod = (
    nextKind: 'month' | 'quarter',
    nextYear: number,
    nextMonth: number,
    nextQuarter: 1 | 2 | 3 | 4,
  ) => {
    setPeriodKind(nextKind);
    setYear(nextYear);
    setMonth(nextMonth);
    setQuarter(nextQuarter);
    const nextKey = formatFctPeriodKey(nextKind, nextYear, nextMonth, nextQuarter);
    void navigate({
      to: '/$slug/accounting/fct',
      params: { slug },
      search: { ...fctSearch(nextKey, defaultPeriodKey, preservedTab), ...pendingEntity },
      replace: true,
    });
  };
  useEffect(() => {
    if (!entity.ready || !search.legalEntityId || !orgMatchesSlug) return;
    if (matchedSearchEntity) keepEntity(slug, matchedSearchEntity.id);
    void navigate({
      to: '/$slug/accounting/fct',
      params: { slug },
      search: fctSearch(period, defaultPeriodKey, preservedTab),
      replace: true,
    });
  }, [entity.ready, search.legalEntityId, orgMatchesSlug, matchedSearchEntity, slug, navigate, period, defaultPeriodKey, preservedTab]);

  const activeScopeKey = `${slug ?? ''}|${period}|${activeEntityId ?? ''}`;
  const activeScopeRef = useRef(activeScopeKey);
  activeScopeRef.current = activeScopeKey;

  const yearOptions = useMemo(() => {
    const out = new Set<number>();
    for (let y = initial.year + 1; y >= initial.year - 4; y -= 1) out.add(y);
    out.add(year);
    return [...out].sort((a, b) => b - a);
  }, [initial.year, year]);

  const periodQuery = useQuery({
    ...orpc.financeTax.fctPeriod.queryOptions({
      input: {
        period,
        ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
      },
    }),
    enabled: entity.ready && orgMatchesSlug,
  });

  const report = orgMatchesSlug ? periodQuery.data : undefined;
  const candidateCount = report?.candidates.length ?? 0;

  // Ly coworker in-screen classification suggestions (advisory only; works 100% with AI off).
  const suggestQuery = useQuery({
    ...orpc.financeTax.fctSuggest.queryOptions({
      input: {
        period,
        language: locale,
        ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
      },
    }),
    enabled: entity.ready && orgMatchesSlug && candidateCount > 0,
    retry: false,
  });

  const suggestData = orgMatchesSlug ? suggestQuery.data : undefined;
  const suggestionByDocId = useMemo(() => {
    const map = new Map<string, FctSuggestionItem>();
    for (const item of suggestData?.suggestions ?? []) {
      map.set(item.documentId, item);
    }
    return map;
  }, [suggestData]);

  // Draft creation / edit state
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<DraftFormState>(EMPTY_DRAFT_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [addingDocId, setAddingDocId] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [postingDate, setPostingDate] = useState<string>(today);
  const [createdProposal, setCreatedProposal] = useState<{ proposalId: string; assessmentId: string } | null>(null);

  // Assessment search, status filter, exposure/date sort, and CSV export status
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<FctStatusFilter>('all');
  const [sortOrder, setSortOrder] = useState<FctSortOrder>('highestTotalFct');
  const [csvStatus, setCsvStatus] = useState<{
    readonly kind: 'exported' | 'failed';
    readonly count: number;
    readonly seq: number;
  } | null>(null);

  // ConfirmDialog controlled states for Void and R3 Posting
  const [voidTarget, setVoidTarget] = useState<FctAssessmentViewContract | null>(null);
  const [postTarget, setPostTarget] = useState<FctAssessmentViewContract | null>(null);

  // Receipt upload state (returnKind: 'fct_01_ntnn')
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const receiptFileSeqRef = useRef(0);
  // Bumped on every manual file pick so an in-flight GNT parse cannot overwrite the newer file (#10993).
  const [manualPickCount, setManualPickCount] = useState(0);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [computedSha256, setComputedSha256] = useState<string | null>(null);
  const [gntParsed, setGntParsed] = useState<TaxFilingReceiptParseOut | null>(null);
  const [uploadedPrefill, setUploadedPrefill] = useState<{
    fileId: string;
    fileSha256: string;
    fileName: string;
    contentType: TaxFilingReceiptParseOut['contentType'];
  } | null>(null);
  const [hashing, setHashing] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [receiptNumber, setReceiptNumber] = useState('');
  const [submittedOn, setSubmittedOn] = useState<string>(today);
  const [receiptNotice, setReceiptNotice] = useState<string | null>(null);
  const [downloadingReceipt, setDownloadingReceipt] = useState(false);
  const [receiptDownloadErr, setReceiptDownloadErr] = useState<string | null>(null);
  const gntParsedRef = useRef<TaxFilingReceiptParseOut | null>(null);

  // Synchronously clear all scope-bound UI state on [slug, period, entity.legalEntityId] switches so no stale
  // dialogs, notices, GNT uploads, or filters ever flash across tenant/entity/period transitions (#12880).
  const [seenScopeKey, setSeenScopeKey] = useState(activeScopeKey);
  if (seenScopeKey !== activeScopeKey) {
    setSeenScopeKey(activeScopeKey);
    setFormOpen(false);
    setForm(EMPTY_DRAFT_FORM);
    setFormError(null);
    setAddingDocId(null);
    setActionNotice(null);
    setPostingDate(today);
    setCreatedProposal(null);
    setVoidTarget(null);
    setPostTarget(null);
    setSelectedFile(null);
    setComputedSha256(null);
    setUploadedPrefill(null);
    setGntParsed(null);
    setHashing(false);
    setFileError(null);
    setReceiptNumber('');
    setSubmittedOn(today);
    setReceiptNotice(null);
    setDownloadingReceipt(false);
    setReceiptDownloadErr(null);
    setSearchQuery('');
    setStatusFilter('all');
    setSortOrder('highestTotalFct');
    setCsvStatus(null);
  }

  const resetUnmodifiedPrefillFields = (prevParsed: TaxFilingReceiptParseOut | null) => {
    if (!prevParsed) return;
    const prevPatch = buildGntPrefillPatch(prevParsed);
    const prevReceiptNumber = prevPatch.receiptNumber?.slice(0, 120);
    setReceiptNumber((curr) => resetUnmodifiedGntField(curr, prevReceiptNumber, ''));
    setSubmittedOn((curr) => resetUnmodifiedGntField(curr, prevPatch.submittedOn, today));
  };

  const canFile = orgMatchesSlug && canMarkFiled(orgQuery.data?.role);

  const refreshPeriod = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.financeTax.fctPeriod.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.financeTax.fctSuggest.key() });
  };

  const upsertMutation = useMutation({
    mutationFn: (payload: {
      id?: string;
      purchaseDocumentId?: string | null;
      partyId?: string | null;
      contractMode: FctContractModeContract;
      serviceCategory: FctServiceCategoryContract;
      currency: string;
      foreignAmount: string;
      exchangeRate: string;
      deductibleVat: boolean;
      scopeKey: string;
    }) => {
      if (!orgMatchesSlug || payload.scopeKey !== activeScopeRef.current) {
        return Promise.reject(new Error('org_mismatch'));
      }
      return client.financeTax.fctUpsert({
        ...(payload.id ? { id: payload.id } : {}),
        ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
        period,
        purchaseDocumentId: payload.purchaseDocumentId ?? null,
        partyId: payload.partyId ?? null,
        contractMode: payload.contractMode,
        serviceCategory: payload.serviceCategory,
        currency: payload.currency.trim().toUpperCase(),
        foreignAmount: payload.foreignAmount.trim(),
        exchangeRate: payload.exchangeRate.trim(),
        deductibleVat: payload.deductibleVat,
        idempotencyKey: crypto.randomUUID(),
      });
    },
    onSuccess: (_data, variables) => {
      if (variables.scopeKey !== activeScopeRef.current) return;
      setFormOpen(false);
      setForm(EMPTY_DRAFT_FORM);
      setFormError(null);
      setAddingDocId(null);
      setActionNotice(t('messages.saved'));
      refreshPeriod();
    },
    onError: (_err, variables) => {
      if (variables.scopeKey !== activeScopeRef.current) return;
      setAddingDocId(null);
    },
  });

  const voidMutation = useMutation({
    mutationFn: (payload: { assessmentId: string; scopeKey: string }) => {
      if (!orgMatchesSlug || payload.scopeKey !== activeScopeRef.current) {
        return Promise.reject(new Error('org_mismatch'));
      }
      return client.financeTax.fctVoid({
        id: payload.assessmentId,
        ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
        idempotencyKey: crypto.randomUUID(),
      });
    },
    onSuccess: (_data, variables) => {
      if (variables.scopeKey !== activeScopeRef.current) return;
      setVoidTarget(null);
      setActionNotice(t('messages.voided'));
      refreshPeriod();
    },
  });

  const postProposalMutation = useMutation({
    mutationFn: (payload: {
      assessmentId: string;
      postingDate: string;
      scopeKey: string;
    }) => {
      if (!orgMatchesSlug || payload.scopeKey !== activeScopeRef.current) {
        return Promise.reject(new Error('org_mismatch'));
      }
      return client.inbox.request({
        command: 'finance.journal_voucher.record',
        idempotencyKey: crypto.randomUUID(),
        input: {
          fct: {
            assessmentId: payload.assessmentId,
            ...(payload.postingDate.length === 10 ? { date: payload.postingDate } : {}),
            ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
          },
        },
      });
    },
    onSuccess: (data, variables) => {
      if (variables.scopeKey !== activeScopeRef.current) return;
      setCreatedProposal({
        proposalId: data.proposalId,
        assessmentId: variables.assessmentId,
      });
      setPostTarget(null);
      refreshPeriod();
    },
  });

  const downloadExport = async (path: string, filename: string) => {
    if (!orgMatchesSlug) throw new Error('org_mismatch');
    const scopeKey = activeScopeRef.current;
    const response = await apiFetch(`${path}?${exportQuery({ period }, activeEntityId)}`);
    if (scopeKey !== activeScopeRef.current) return;
    const blob = await response.blob();
    if (scopeKey !== activeScopeRef.current) return;
    const safeFilename = sanitizeDownloadFilename(filename);
    const url = URL.createObjectURL(blob);
    let anchor: HTMLAnchorElement | null = null;
    let clicked = false;
    try {
      anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = safeFilename;
      anchor.rel = 'noopener noreferrer';
      document.body.appendChild(anchor);
      anchor.click();
      clicked = true;
    } finally {
      anchor?.remove();
      if (clicked) {
        setTimeout(() => {
          URL.revokeObjectURL(url);
        }, FCT_WORKPAPER_CSV_REVOKE_DELAY_MS);
      } else {
        URL.revokeObjectURL(url);
      }
    }
  };

  const exportXlsx = useMutation({
    mutationFn: () =>
      downloadExport(
        '/api/export/fct-01ntnn.xlsx',
        t('exports.xlsxFilename', { period, org: slug || getCurrentOrg() || 'org' }),
      ),
  });

  const exportXml = useMutation({
    mutationFn: () =>
      downloadExport(
        '/api/export/fct-01ntnn.xml',
        t('exports.xmlFilename', { period, org: slug || getCurrentOrg() || 'org' }),
      ),
  });

  const recordReceiptMutation = useMutation({
    mutationFn: async (scopeKey: string) => {
      if (!orgMatchesSlug || !canFile || scopeKey !== activeScopeRef.current) {
        throw new Error('org_mismatch');
      }
      if (uploadedPrefill) {
        return client.financeMonthEnd.taxFilingReceipts.record({
          ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
          period,
          returnKind: 'fct_01_ntnn',
          fileId: uploadedPrefill.fileId,
          fileSha256: uploadedPrefill.fileSha256,
          fileName: uploadedPrefill.fileName,
          contentType: uploadedPrefill.contentType,
          receiptNumber: receiptNumber.trim() ? receiptNumber.trim() : null,
          submittedOn,
        });
      }
      if (!selectedFile || !computedSha256) throw new Error('missing_file');
      const contentType = resolveReceiptContentType(selectedFile);
      if (!contentType) throw new Error(t('filing.invalidFileType'));
      const uploaded = await uploadFiles([selectedFile], 'document', slug);
      if (scopeKey !== activeScopeRef.current) throw new Error('scope_changed');
      const stored = uploaded.files[0];
      if (!stored) throw new Error('upload_failed');
      return client.financeMonthEnd.taxFilingReceipts.record({
        ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
        period,
        returnKind: 'fct_01_ntnn',
        fileId: stored.fileId,
        fileSha256: computedSha256,
        fileName: selectedFile.name,
        contentType,
        receiptNumber: receiptNumber.trim() ? receiptNumber.trim() : null,
        submittedOn,
      });
    },
    onSuccess: (_data, scopeKey) => {
      if (scopeKey !== activeScopeRef.current) return;
      receiptFileSeqRef.current += 1;
      setSelectedFile(null);
      setComputedSha256(null);
      setUploadedPrefill(null);
      gntParsedRef.current = null;
      setGntParsed(null);
      setReceiptNumber('');
      setSubmittedOn(today);
      if (fileInputRef.current) fileInputRef.current.value = '';
      setReceiptNotice(t('filing.uploadSuccess'));
      refreshPeriod();
    },
  });

  const resetUpsert = upsertMutation.reset;
  const resetVoid = voidMutation.reset;
  const resetPostProposal = postProposalMutation.reset;
  const resetExportXlsx = exportXlsx.reset;
  const resetExportXml = exportXml.reset;
  const resetRecordReceipt = recordReceiptMutation.reset;

  useEffect(() => {
    receiptFileSeqRef.current += 1;
    gntParsedRef.current = null;
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (searchInputRef.current) searchInputRef.current.value = '';
    resetUpsert();
    resetVoid();
    resetPostProposal();
    resetExportXlsx();
    resetExportXml();
    resetRecordReceipt();
  }, [
    slug,
    period,
    activeEntityId,
    resetUpsert,
    resetVoid,
    resetPostProposal,
    resetExportXlsx,
    resetExportXml,
    resetRecordReceipt,
  ]);

  const handleReceiptFileChange = async (file: File | null) => {
    if (!orgMatchesSlug || !canFile) return;
    const seq = ++receiptFileSeqRef.current;
    setManualPickCount((n) => n + 1);
    setFileError(null);
    setReceiptNotice(null);
    setUploadedPrefill(null);
    resetUnmodifiedPrefillFields(gntParsedRef.current);
    gntParsedRef.current = null;
    setGntParsed(null);
    setHashing(false);
    if (!file) {
      setSelectedFile(null);
      setComputedSha256(null);
      return;
    }
    const contentType = resolveReceiptContentType(file);
    if (!contentType) {
      setSelectedFile(null);
      setComputedSha256(null);
      setFileError(t('filing.invalidFileType'));
      return;
    }
    setSelectedFile(file);
    setHashing(true);
    try {
      const hash = await computeFileSha256Hex(file);
      if (seq !== receiptFileSeqRef.current) return;
      setComputedSha256(hash);
    } catch {
      if (seq === receiptFileSeqRef.current) {
        setSelectedFile(null);
        setComputedSha256(null);
        setFileError(t('filing.hashError'));
      }
    } finally {
      if (seq === receiptFileSeqRef.current) setHashing(false);
    }
  };

  const handleFctGntPrefilled = (result: TaxFilingReceiptParseOut, file: File) => {
    if (!orgMatchesSlug || !canFile) return;
    receiptFileSeqRef.current += 1;
    setHashing(false);
    setFileError(null);
    setReceiptNotice(null);
    resetUnmodifiedPrefillFields(gntParsedRef.current);
    gntParsedRef.current = result;
    setGntParsed(result);
    setSelectedFile(file);
    setComputedSha256(result.fileSha256);
    setUploadedPrefill({
      fileId: result.fileId,
      fileSha256: result.fileSha256,
      fileName: result.fileName,
      contentType: result.contentType,
    });
    const patch = buildGntPrefillPatch(result);
    if (patch.receiptNumber !== undefined) setReceiptNumber(patch.receiptNumber.slice(0, 120));
    if (patch.submittedOn !== undefined) setSubmittedOn(patch.submittedOn);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleClearFctGntPrefill = () => {
    receiptFileSeqRef.current += 1;
    setHashing(false);
    resetUnmodifiedPrefillFields(gntParsedRef.current);
    gntParsedRef.current = null;
    setGntParsed(null);
    setUploadedPrefill(null);
    setSelectedFile(null);
    setComputedSha256(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleDownloadReceipt = async (receiptId: string) => {
    if (!orgMatchesSlug) return;
    const scopeKey = activeScopeRef.current;
    setReceiptDownloadErr(null);
    setDownloadingReceipt(true);
    try {
      const res = await client.financeMonthEnd.taxFilingReceipts.download({ receiptId });
      if (scopeKey !== activeScopeRef.current) return;
      const blob = decodeBase64ToBlob(res.contentBase64, res.contentType);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = res.fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch {
      if (scopeKey === activeScopeRef.current) {
        setReceiptDownloadErr(t('filing.downloadError'));
      }
    } finally {
      if (scopeKey === activeScopeRef.current) {
        setDownloadingReceipt(false);
      }
    }
  };

  const handleQuickAddCandidate = (candidate: FctCandidateDocumentContract) => {
    if (!orgMatchesSlug) return;
    const suggestion = suggestionByDocId.get(candidate.documentId);
    const hasPairedFx = Boolean(
      candidate.foreignTotal &&
        candidate.exchangeRate &&
        money(candidate.foreignTotal).gt(0) &&
        money(candidate.exchangeRate).gt(0),
    );
    const currency = hasPairedFx ? candidate.currency || 'USD' : 'VND';
    const foreignAmount = hasPairedFx ? candidate.foreignTotal! : candidate.totalVnd;
    const exchangeRate = hasPairedFx ? candidate.exchangeRate! : '1';
    setAddingDocId(candidate.documentId);
    upsertMutation.mutate({
      purchaseDocumentId: candidate.documentId,
      partyId: candidate.partyId,
      contractMode: suggestion?.suggestedContractMode ?? 'net',
      serviceCategory: suggestion?.suggestedCategory ?? 'services_saas',
      currency,
      foreignAmount,
      exchangeRate,
      deductibleVat: true,
      scopeKey: activeScopeRef.current,
    });
  };

  const handleOpenEdit = (row: FctAssessmentViewContract) => {
    if (!orgMatchesSlug) return;
    setFormError(null);
    setForm({
      id: row.id,
      purchaseDocumentId: row.purchaseDocumentId,
      partyId: row.partyId,
      contractorLabel: row.partyName,
      contractMode: row.contractMode,
      serviceCategory: row.serviceCategory,
      currency: row.currency,
      foreignAmount: row.foreignAmount,
      exchangeRate: row.exchangeRate,
      deductibleVat: row.deductibleVat,
    });
    setFormOpen(true);
  };

  const livePreview = useMemo(
    () =>
      previewFctCalculation({
        contractMode: form.contractMode,
        serviceCategory: form.serviceCategory,
        foreignAmount: form.foreignAmount,
        exchangeRate: form.exchangeRate,
      }),
    [form.contractMode, form.serviceCategory, form.foreignAmount, form.exchangeRate],
  );

  const handleSaveForm = (e: FormEvent) => {
    e.preventDefault();
    if (!orgMatchesSlug) return;
    setFormError(null);
    if (!/^[A-Z]{3}$/.test(form.currency.trim().toUpperCase())) {
      setFormError(t('form.invalidCurrency'));
      return;
    }
    if (!livePreview) {
      setFormError(t('form.invalidAmounts'));
      return;
    }
    upsertMutation.mutate({
      ...(form.id ? { id: form.id } : {}),
      purchaseDocumentId: form.purchaseDocumentId ?? null,
      partyId: form.partyId ?? null,
      contractMode: form.contractMode,
      serviceCategory: form.serviceCategory,
      currency: form.currency.trim().toUpperCase(),
      foreignAmount: form.foreignAmount.trim(),
      exchangeRate: form.exchangeRate.trim(),
      deductibleVat: form.deductibleVat,
      scopeKey: activeScopeRef.current,
    });
  };

  const aiUsed = suggestData?.ai === 'used' && !suggestData.fallback;
  const exportError = orgMatchesSlug ? (exportXlsx.error ?? exportXml.error) : null;

  const categoryLabel = useCallback(
    (category: FctServiceCategoryContract) => t(`categories.${category}`),
    [t],
  );
  const unnamedContractorLabel = t('table.unnamedContractor');

  const allAssessments = useMemo(() => report?.assessments ?? [], [report?.assessments]);
  const statusCounts = useMemo(
    () => countFctAssessmentsByStatus(allAssessments),
    [allAssessments],
  );
  const visibleAssessments = useMemo(
    () =>
      selectFctAssessments(allAssessments, {
        status: statusFilter,
        query: searchQuery,
        sortOrder,
        categoryLabel,
        unnamedContractorLabel,
      }),
    [allAssessments, statusFilter, searchQuery, sortOrder, categoryLabel, unnamedContractorLabel],
  );
  const filteredSubtotals = useMemo(
    () =>
      computeFctFilteredSubtotals({
        visibleAssessments,
        totalCount: allAssessments.length,
        statusFilter,
      }),
    [visibleAssessments, allAssessments.length, statusFilter],
  );
  const hasActiveFilters =
    searchQuery.trim() !== '' || statusFilter !== 'all' || sortOrder !== 'highestTotalFct';

  const handleResetFilters = () => {
    setSearchQuery('');
    if (searchInputRef.current) searchInputRef.current.value = '';
    setStatusFilter('all');
    setSortOrder('highestTotalFct');
    setCsvStatus(null);
  };

  const buildSummaryRowLabel = (subtotals: FctFilteredSubtotals): string => {
    if (subtotals.voidedOnly) {
      return t('workpaperCsv.summaryRowVoidedOnly', { count: String(subtotals.includedCount) });
    }
    if (subtotals.excludedVoidedCount > 0) {
      return t('workpaperCsv.summaryRowVoidedExcluded', {
        count: String(subtotals.includedCount),
        voided: String(subtotals.excludedVoidedCount),
      });
    }
    return t('workpaperCsv.summaryRow', { count: String(subtotals.includedCount) });
  };

  const handleExportWorkpaperCsv = () => {
    if (!orgMatchesSlug || !report) return;
    // Read live search input synchronously on click so exported rows always match what the user typed (#12880).
    const liveQuery = searchInputRef.current ? searchInputRef.current.value : searchQuery;
    if (liveQuery !== searchQuery) setSearchQuery(liveQuery);
    const liveAssessments = selectFctAssessments(report.assessments, {
      status: statusFilter,
      query: liveQuery,
      sortOrder,
      categoryLabel,
      unnamedContractorLabel,
    });
    if (liveAssessments.length === 0) return;

    const liveSubtotals = computeFctFilteredSubtotals({
      visibleAssessments: liveAssessments,
      totalCount: report.assessments.length,
      statusFilter,
    });

    const csv = buildFctWorkpaperCsv({
      assessments: liveAssessments,
      subtotals: liveSubtotals,
      labels: {
        headers: {
          contractor: t('workpaperCsv.headers.contractor'),
          invoice: t('workpaperCsv.headers.invoice'),
          invoiceDate: t('workpaperCsv.headers.invoiceDate'),
          contractMode: t('workpaperCsv.headers.contractMode'),
          category: t('workpaperCsv.headers.category'),
          rates: t('workpaperCsv.headers.rates'),
          baseVnd: t('workpaperCsv.headers.baseVnd'),
          vatAmountVnd: t('workpaperCsv.headers.vatAmountVnd'),
          citAmountVnd: t('workpaperCsv.headers.citAmountVnd'),
          totalTaxVnd: t('workpaperCsv.headers.totalTaxVnd'),
          status: t('workpaperCsv.headers.status'),
        },
        unnamedContractor: unnamedContractorLabel,
        categoryLabel,
        statusLabel: (status) => t(`statuses.${status}`),
        summaryRowLabel: buildSummaryRowLabel,
      },
    });
    const filename = fctWorkpaperCsvFilename({
      orgSlug: slug,
      period,
      status: statusFilter,
      filtered: liveQuery.trim() !== '',
    });
    const ok = downloadFctWorkpaperCsv(filename, csv);
    setCsvStatus((prev) => ({
      kind: ok ? 'exported' : 'failed',
      count: ok ? liveAssessments.length : 0,
      seq: (prev?.seq ?? 0) + 1,
    }));
  };

  const assessmentHead = useMemo(
    () => [
      t('table.contractor'),
      t('table.mode'),
      t('table.category'),
      t('table.rates'),
      t('table.baseVnd'),
      t('table.vatAmount'),
      t('table.citAmount'),
      t('table.totalTax'),
      t('table.status'),
      t('table.actions'),
    ],
    [t],
  );

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/$slug/accounting/reports"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'min-h-11 focus-visible:ring-2 focus-visible:ring-ring')}
              data-testid="fct-back-reports"
            >
              {t('backToReports')}
            </Link>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              loading={exportXlsx.isPending}
              disabled={!orgMatchesSlug || !report}
              onClick={() => exportXlsx.mutate()}
              data-testid="fct-export-xlsx"
            >
              {t('exports.downloadXlsx')}
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              className="min-h-11"
              loading={exportXml.isPending}
              disabled={!orgMatchesSlug || !report}
              onClick={() => exportXml.mutate()}
              data-testid="fct-export-xml"
            >
              {t('exports.downloadXml')}
            </Button>
          </div>
        }
      />

      {exportError && (
        <div className="accounting-panel-reveal mb-4">
          <ErrorText>{errorMessage(exportError)}</ErrorText>
        </div>
      )}

      {orgMatchesSlug && actionNotice && (
        <div className="accounting-panel-reveal mb-4">
          <Notice>{actionNotice}</Notice>
        </div>
      )}

      {orgMatchesSlug && createdProposal && (
        <Alert role="status" aria-live="polite" className="accounting-panel-reveal mb-4" data-testid="fct-proposal-created">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{t('messages.proposalCreated')}</span>
            <Link
              to="/$slug/inbox/$id"
              params={{ slug, id: createdProposal.proposalId }}
              className="inline-flex min-h-11 items-center rounded-sm font-medium text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="fct-proposal-inbox-link"
            >
              {t('messages.viewProposalInInbox')}
            </Link>
          </AlertDescription>
        </Alert>
      )}

      {/* Period Filter Bar */}
      <Card className="mb-6 p-4" data-testid="fct-filters">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="fct-period-kind" className="text-xs font-medium text-muted-foreground">
              {t('period.kindLabel')}
            </label>
            <NativeSelect
              id="fct-period-kind"
              value={periodKind}
              onChange={(e) => applyPeriod(e.target.value as 'month' | 'quarter', year, month, quarter)}
              className="min-h-11"
              data-testid="fct-period-kind"
            >
              <NativeSelectOption value="month">{t('period.month')}</NativeSelectOption>
              <NativeSelectOption value="quarter">{t('period.quarter')}</NativeSelectOption>
            </NativeSelect>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="fct-period-year" className="text-xs font-medium text-muted-foreground">
              {t('period.yearLabel')}
            </label>
            <NativeSelect
              id="fct-period-year"
              value={String(year)}
              onChange={(e) => applyPeriod(periodKind, Number(e.target.value), month, quarter)}
              className="min-h-11"
              data-testid="fct-period-year"
            >
              {yearOptions.map((y) => (
                <NativeSelectOption key={y} value={String(y)}>
                  {String(y)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {periodKind === 'month' ? (
            <div className="flex flex-col gap-1">
              <label htmlFor="fct-period-month" className="text-xs font-medium text-muted-foreground">
                {t('period.monthLabel')}
              </label>
              <NativeSelect
                id="fct-period-month"
                value={String(month)}
                onChange={(e) => applyPeriod(periodKind, year, Number(e.target.value), quarter)}
                className="min-h-11"
                data-testid="fct-period-month"
              >
                {MONTHS.map((m) => (
                  <NativeSelectOption key={m} value={String(m)}>
                    {t('period.monthOption', { month: String(m) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              <label htmlFor="fct-period-quarter" className="text-xs font-medium text-muted-foreground">
                {t('period.quarterLabel')}
              </label>
              <NativeSelect
                id="fct-period-quarter"
                value={String(quarter)}
                onChange={(e) => applyPeriod(periodKind, year, month, Number(e.target.value) as 1 | 2 | 3 | 4)}
                className="min-h-11"
                data-testid="fct-period-quarter"
              >
                {QUARTERS.map((q) => (
                  <NativeSelectOption key={q} value={String(q)}>
                    {t('period.quarterOption', { quarter: String(q) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {report && (
            <div
              className="ml-auto flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
              role="status"
              aria-live="polite"
              data-testid="fct-live-status"
            >
              <span>
                {t('period.rangeSummary', {
                  from: f.date(report.period.from),
                  to: f.date(report.period.to),
                })}
              </span>
              <Badge
                variant={report.filingLifecycle === 'receipt_stored' ? 'default' : 'outline'}
                className="accounting-status-badge"
                data-testid="fct-filing-lifecycle-badge"
              >
                {t(`filing.status.${report.filingLifecycle}`)}
              </Badge>
            </div>
          )}
        </div>
      </Card>

      {orgLoadError ? (
        <div className="accounting-panel-reveal">
          <LoadError
            error={orgLoadError}
            refetch={() => void orgQuery.refetch()}
            isFetching={orgQuery.isFetching}
          />
        </div>
      ) : orgMatchesSlug && periodQuery.isError ? (
        <div className="accounting-panel-reveal">
          <LoadError
            error={periodQuery.error}
            refetch={() => void periodQuery.refetch()}
            isFetching={periodQuery.isFetching}
          />
        </div>
      ) : !orgMatchesSlug || periodQuery.isPending || !report ? (
        <div className="space-y-4">
          <StatStrip columns={4} className="mb-6" data-testid="fct-stat-strip-skeleton">
            {[0, 1, 2, 3].map((i) => (
              <CardSkeleton key={i} className="min-h-[104px]" />
            ))}
          </StatStrip>
          <div className="flex gap-2">
            <Skeleton className="h-11 w-36 rounded-md" />
            <Skeleton className="h-11 w-36 rounded-md" />
          </div>
          <div data-testid="fct-table-skeleton">
            <TableSkeleton rows={5} columns={10} rowClassName="min-h-11 py-2" />
          </div>
        </div>
      ) : (
        <>
          {/* 4-column StatStrip (Base VND, FCT VAT, FCT CIT, Total FCT Payable) */}
          <StatStrip columns={4} className="accounting-entry-reveal mb-6" data-testid="fct-kpis">
            <StatCard
              label={t('kpi.baseVnd')}
              value={<MoneyText>{f.money(report.totals.baseVnd, 'VND')}</MoneyText>}
              hint={t('kpi.countHint', { count: String(report.totals.count) })}
              data-testid="fct-kpi-base"
            />
            <StatCard
              label={t('kpi.vatAmount')}
              value={<MoneyText>{f.money(report.totals.vatAmountVnd, 'VND')}</MoneyText>}
              hint={t('kpi.vatHint')}
              data-testid="fct-kpi-vat"
            />
            <StatCard
              label={t('kpi.citAmount')}
              value={<MoneyText>{f.money(report.totals.citAmountVnd, 'VND')}</MoneyText>}
              hint={t('kpi.citHint')}
              data-testid="fct-kpi-cit"
            />
            <StatCard
              label={t('kpi.totalPayable')}
              value={<MoneyText>{f.money(report.totals.totalTaxVnd, 'VND')}</MoneyText>}
              hint={t('kpi.statusBreakdown', {
                draft: String(report.totals.draftCount),
                posted: String(report.totals.postedCount),
              })}
              data-testid="fct-kpi-total"
            />
          </StatStrip>

          <Tabs value={activeTab} onValueChange={(next) => handleTabChange(next as FctTab)} className="space-y-4">
            <TabsList className="w-full justify-start overflow-x-auto">
              <TabsTrigger value="assessments" className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring" data-testid="fct-tab-assessments">
                {t('tabs.assessments')}
              </TabsTrigger>
              <TabsTrigger value="filing" className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring" data-testid="fct-tab-filing">
                {t('tabs.filing')}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="assessments" className="accounting-entry-reveal space-y-6">
              {/* Candidate Foreign Purchases Panel with Ly In-Screen Assist (NO chat) */}
              {report.candidates.length > 0 && (
                <ProposalSurface
                  as="section"
                  proposed={aiUsed}
                  className="accounting-panel-reveal"
                  data-testid="fct-candidates-panel"
                  data-ai-mode={aiUsed ? 'ai' : 'fallback'}
                >
                  <CoworkerAttribution
                    coworker="finance"
                    title={t('candidates.title')}
                    titleAs="h2"
                    badgeLabel={aiUsed ? t('candidates.aiBadge') : t('candidates.fallbackBadge')}
                    badgeVariant={aiUsed ? 'proposal' : 'secondary'}
                    source={aiUsed ? t('candidates.aiSource') : t('candidates.fallbackSource')}
                    tag={aiUsed ? 'ai' : 'rule'}
                  />
                  <p className="mt-2 text-xs text-muted-foreground">{t('candidates.subtitle')}</p>

                  {upsertMutation.isError && (
                    <div className="mt-2">
                      <ErrorText>{errorMessage(upsertMutation.error)}</ErrorText>
                    </div>
                  )}

                  <div className="accounting-table-region">
                    <ul className="mt-3 space-y-2.5" data-testid="fct-candidates-list">
                      {report.candidates.map((candidate) => {
                        const suggestion = suggestionByDocId.get(candidate.documentId);
                        const category = suggestion?.suggestedCategory ?? 'services_saas';
                        const mode = suggestion?.suggestedContractMode ?? 'net';
                        const spec = FCT_RATE_SPECS[category];
                        return (
                          <li
                            key={candidate.documentId}
                            className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3 sm:flex-row sm:items-center sm:justify-between"
                            data-testid={`fct-candidate-${candidate.documentId}`}
                          >
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium text-foreground">{candidate.partyName}</span>
                                <Badge variant="outline" className="font-mono text-xs">
                                  {candidate.currency}
                                </Badge>
                                <span className="text-xs text-muted-foreground tabular-nums">
                                  {candidate.invoiceSeries}-{candidate.invoiceNumber} · {f.date(candidate.invoiceDate)}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                                <span>
                                  {t('candidates.amountLine', {
                                    foreign: candidate.foreignTotal ?? candidate.totalVnd,
                                    currency: candidate.currency,
                                    vnd: f.money(candidate.totalVnd, 'VND'),
                                  })}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                <Badge
                                  variant={suggestion?.source === 'ai' ? 'proposal' : 'secondary'}
                                  className="accounting-status-badge"
                                  data-testid={`fct-candidate-badge-${candidate.documentId}`}
                                >
                                  {t(`categories.${category}`)} · {mode.toUpperCase()} ({spec.vatPercent} / {spec.citPercent})
                                </Badge>
                                {suggestion?.reason && (
                                  <span className="text-xs text-muted-foreground">{suggestion.reason}</span>
                                )}
                              </div>
                            </div>
                            <Button
                              type="button"
                              size="sm"
                              className="min-h-11 shrink-0"
                              loading={upsertMutation.isPending && addingDocId === candidate.documentId}
                              disabled={upsertMutation.isPending}
                              onClick={() => handleQuickAddCandidate(candidate)}
                              data-testid={`fct-candidate-add-${candidate.documentId}`}
                            >
                              {t('candidates.addAction')}
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                </ProposalSurface>
              )}

              {/* 01/NTNN Assessments Section */}
              <section className="space-y-4" data-testid="fct-assessments-section">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">{t('table.title')}</h2>
                    <p className="text-xs text-muted-foreground">{t('table.subtitle')}</p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => {
                      setFormError(null);
                      setForm(EMPTY_DRAFT_FORM);
                      setFormOpen((prev) => !prev);
                    }}
                    data-testid="fct-toggle-form"
                  >
                    {formOpen ? t('form.closeAction') : t('form.newAction')}
                  </Button>
                </div>

                {/* Manual Add / Edit FCT Draft Form */}
                {formOpen && (
                  <Card className="accounting-panel-reveal p-4" data-testid="fct-draft-form-card">
                    <form onSubmit={handleSaveForm} className="space-y-4" data-testid="fct-draft-form">
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-semibold text-foreground">
                          {form.id ? t('form.editTitle') : t('form.createTitle')}
                        </h3>
                        {form.contractorLabel && (
                          <span className="text-xs text-muted-foreground">{form.contractorLabel}</span>
                        )}
                      </div>

                      {formError && <ErrorText>{formError}</ErrorText>}
                      {upsertMutation.isError && <ErrorText>{errorMessage(upsertMutation.error)}</ErrorText>}

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        <label className="block text-xs font-medium text-foreground">
                          <span>{t('form.contractModeLabel')}</span>
                          <NativeSelect
                            value={form.contractMode}
                            onChange={(e) =>
                              setForm((prev) => ({
                                ...prev,
                                contractMode: e.target.value as FctContractModeContract,
                              }))
                            }
                            className="mt-1 w-full [&_select]:min-h-11"
                            data-testid="fct-form-mode"
                          >
                            {FCT_CONTRACT_MODE_VALUES.map((mode) => (
                              <NativeSelectOption key={mode} value={mode}>
                                {t(`modes.${mode}`)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </label>

                        <label className="block text-xs font-medium text-foreground sm:col-span-2">
                          <span>{t('form.categoryLabel')}</span>
                          <NativeSelect
                            value={form.serviceCategory}
                            onChange={(e) =>
                              setForm((prev) => ({
                                ...prev,
                                serviceCategory: e.target.value as FctServiceCategoryContract,
                              }))
                            }
                            className="mt-1 w-full [&_select]:min-h-11"
                            data-testid="fct-form-category"
                          >
                            {FCT_SERVICE_CATEGORY_VALUES.map((cat) => {
                              const spec = FCT_RATE_SPECS[cat];
                              return (
                                <NativeSelectOption key={cat} value={cat}>
                                  {t(`categories.${cat}`)} ({spec.vatPercent} VAT / {spec.citPercent} CIT)
                                </NativeSelectOption>
                              );
                            })}
                          </NativeSelect>
                        </label>

                        <label className="block text-xs font-medium text-foreground">
                          <span>{t('form.currencyLabel')}</span>
                          <Input
                            value={form.currency}
                            maxLength={3}
                            onChange={(e) => setForm((prev) => ({ ...prev, currency: e.target.value.toUpperCase() }))}
                            className="mt-1 min-h-11 font-mono uppercase"
                            data-testid="fct-form-currency"
                          />
                        </label>

                        <label className="block text-xs font-medium text-foreground">
                          <span>{t('form.foreignAmountLabel')}</span>
                          <Input
                            value={form.foreignAmount}
                            inputMode="decimal"
                            placeholder="1000.00"
                            onChange={(e) => setForm((prev) => ({ ...prev, foreignAmount: e.target.value }))}
                            className="mt-1 min-h-11 font-mono tabular-nums"
                            data-testid="fct-form-foreign-amount"
                          />
                        </label>

                        <label className="block text-xs font-medium text-foreground">
                          <span>{t('form.exchangeRateLabel')}</span>
                          <Input
                            value={form.exchangeRate}
                            inputMode="decimal"
                            placeholder="25000"
                            onChange={(e) => setForm((prev) => ({ ...prev, exchangeRate: e.target.value }))}
                            className="mt-1 min-h-11 font-mono tabular-nums"
                            data-testid="fct-form-exchange-rate"
                          />
                        </label>
                      </div>

                      {form.contractMode === 'net' && (
                        <label className="flex min-h-11 items-center gap-2 text-xs text-foreground">
                          <Checkbox
                            checked={form.deductibleVat}
                            onCheckedChange={(checked) =>
                              setForm((prev) => ({ ...prev, deductibleVat: Boolean(checked) }))
                            }
                            data-testid="fct-form-deductible-vat"
                          />
                          <span>{t('form.deductibleVatLabel')}</span>
                        </label>
                      )}

                      {livePreview && (
                        <div
                          className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-muted/30 p-3 text-xs sm:grid-cols-4"
                          data-testid="fct-form-preview"
                        >
                          <div>
                            <p className="text-muted-foreground">{t('kpi.baseVnd')}</p>
                            <p className="font-mono font-semibold tabular-nums">{f.money(livePreview.baseVnd, 'VND')}</p>
                          </div>
                          <div>
                            <p className="text-muted-foreground">{t('kpi.vatAmount')}</p>
                            <p className="font-mono font-semibold tabular-nums">{f.money(livePreview.vatAmountVnd, 'VND')}</p>
                          </div>
                          <div>
                            <p className="text-muted-foreground">{t('kpi.citAmount')}</p>
                            <p className="font-mono font-semibold tabular-nums">{f.money(livePreview.citAmountVnd, 'VND')}</p>
                          </div>
                          <div>
                            <p className="text-muted-foreground">{t('kpi.totalPayable')}</p>
                            <p className="font-mono font-semibold tabular-nums">{f.money(livePreview.totalTaxVnd, 'VND')}</p>
                          </div>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          className="min-h-11"
                          onClick={() => {
                            setFormOpen(false);
                            setForm(EMPTY_DRAFT_FORM);
                          }}
                        >
                          {t('form.cancelAction')}
                        </Button>
                        <Button
                          type="submit"
                          className="min-h-11"
                          loading={upsertMutation.isPending}
                          data-testid="fct-form-submit"
                        >
                          {t('form.saveAction')}
                        </Button>
                      </div>
                    </form>
                  </Card>
                )}

                {voidMutation.isError && <ErrorText>{errorMessage(voidMutation.error)}</ErrorText>}
                {postProposalMutation.isError && <ErrorText>{errorMessage(postProposalMutation.error)}</ErrorText>}

                {/* Posting date picker for R3 posting proposals (uses <DateInput>, never raw type="date") */}
                {report.assessments.some((row) => row.status === 'draft') && (
                  <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-muted/20 px-3 py-2">
                    <label htmlFor="fct-posting-date" className="text-xs font-medium text-muted-foreground">
                      {t('table.postingDateLabel')}
                    </label>
                    <DateInput
                      id="fct-posting-date"
                      value={postingDate}
                      onChange={setPostingDate}
                      className="w-44"
                      inputClassName="min-h-11"
                      data-testid="fct-posting-date"
                    />
                    <span className="text-xs text-muted-foreground">{t('table.postingDateHint')}</span>
                  </div>
                )}

                {report.assessments.length === 0 ? (
                  <Empty title={t('empty.title')} hint={t('empty.hint')} />
                ) : (
                  <>
                    {/* Live Search, Status Filter Chips, Exposure/Date Sort, Filtered Subtotals & 01/NTNN CSV Export */}
                    <div
                      className="accounting-panel-reveal space-y-3 rounded-lg border border-border bg-muted/20 p-3"
                      data-testid="fct-assessments-toolbar"
                    >
                      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
                        <div className="min-w-0 flex-1 sm:min-w-56">
                          <label htmlFor={searchInputId} className="block text-xs font-medium text-muted-foreground">
                            {t('filters.searchLabel')}
                          </label>
                          <Input
                            id={searchInputId}
                            ref={searchInputRef}
                            type="search"
                            value={searchQuery}
                            onChange={(e) => {
                              setSearchQuery(e.target.value);
                              setCsvStatus(null);
                            }}
                            placeholder={t('filters.searchPlaceholder')}
                            className="mt-1 min-h-11 w-full"
                            data-testid="fct-search-input"
                          />
                        </div>

                        <div className="w-full sm:w-auto sm:min-w-52">
                          <label htmlFor={sortSelectId} className="block text-xs font-medium text-muted-foreground">
                            {t('filters.sortLabel')}
                          </label>
                          <NativeSelect
                            id={sortSelectId}
                            value={sortOrder}
                            onChange={(e) => {
                              setSortOrder(e.target.value as FctSortOrder);
                              setCsvStatus(null);
                            }}
                            className="mt-1 min-h-11 w-full [&_select]:min-h-11"
                            data-testid="fct-sort-select"
                          >
                            <NativeSelectOption value="highestTotalFct">
                              {t('filters.sort.highestTotalFct')}
                            </NativeSelectOption>
                            <NativeSelectOption value="highestBaseVnd">
                              {t('filters.sort.highestBaseVnd')}
                            </NativeSelectOption>
                            <NativeSelectOption value="invoiceDate">
                              {t('filters.sort.invoiceDate')}
                            </NativeSelectOption>
                          </NativeSelect>
                        </div>

                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-auto min-h-11 w-full shrink-0 whitespace-normal py-2 sm:w-auto focus-visible:ring-2 focus-visible:ring-ring"
                          disabled={!orgMatchesSlug || visibleAssessments.length === 0}
                          aria-label={t('workpaperCsv.exportAria', {
                            label: t('workpaperCsv.exportAction'),
                            count: String(visibleAssessments.length),
                          })}
                          onClick={handleExportWorkpaperCsv}
                          data-testid="fct-export-workpaper-csv"
                        >
                          {t('workpaperCsv.exportAction')}
                        </Button>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div
                          role="group"
                          aria-label={t('filters.statusGroupLabel')}
                          className="flex flex-wrap items-center gap-2"
                          data-testid="fct-status-filters"
                        >
                          {FCT_STATUS_FILTERS.map((status) => (
                            <Button
                              key={status}
                              type="button"
                              size="sm"
                              variant={statusFilter === status ? 'default' : 'outline'}
                              aria-pressed={statusFilter === status}
                              className="h-auto min-h-11 whitespace-normal py-1.5 tabular-nums focus-visible:ring-2 focus-visible:ring-ring"
                              onClick={() => {
                                setStatusFilter(status);
                                setCsvStatus(null);
                              }}
                              data-testid={`fct-status-filter-${status}`}
                            >
                              {t(`filters.status.${status}`, { count: String(statusCounts[status]) })}
                            </Button>
                          ))}
                        </div>

                        {hasActiveFilters && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={handleResetFilters}
                            data-testid="fct-reset-filters"
                          >
                            {t('filters.resetAction')}
                          </Button>
                        )}
                      </div>

                      {/* Exact decimal.js Filtered Tax Subtotal Strip */}
                      <div
                        className="space-y-2 border-t border-border pt-3"
                        data-testid="fct-filtered-subtotals"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                          <span className="font-medium text-foreground">{t('filters.subtotalsTitle')}</span>
                          <p
                            className="min-w-0 break-words tabular-nums"
                            role="status"
                            aria-live="polite"
                            data-testid="fct-filter-live-status"
                          >
                            {t('filters.showingCount', {
                              shown: String(visibleAssessments.length),
                              total: String(report.assessments.length),
                            })}
                            {filteredSubtotals.voidedOnly
                              ? ` ${t('filters.voidedOnlyHint')}`
                              : filteredSubtotals.excludedVoidedCount > 0
                                ? ` ${t('filters.voidedExcludedHint', {
                                    count: String(filteredSubtotals.excludedVoidedCount),
                                  })}`
                                : ''}
                            {csvStatus
                              ? ` ${
                                  csvStatus.kind === 'exported'
                                    ? t('workpaperCsv.exportedStatus', { count: String(csvStatus.count) })
                                    : t('workpaperCsv.exportFailed')
                                }`
                              : ''}
                          </p>
                        </div>

                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                          <div className="min-w-0 rounded-md border border-border bg-card px-3 py-2">
                            <p className="text-xs text-muted-foreground">{t('table.baseVnd')}</p>
                            <p
                              className="mt-0.5 break-words font-mono text-sm font-semibold text-foreground tabular-nums"
                              data-testid="fct-subtotal-base"
                            >
                              {f.money(filteredSubtotals.baseVnd, 'VND')}
                            </p>
                          </div>
                          <div className="min-w-0 rounded-md border border-border bg-card px-3 py-2">
                            <p className="text-xs text-muted-foreground">{t('table.vatAmount')}</p>
                            <p
                              className="mt-0.5 break-words font-mono text-sm font-semibold text-foreground tabular-nums"
                              data-testid="fct-subtotal-vat"
                            >
                              {f.money(filteredSubtotals.vatAmountVnd, 'VND')}
                            </p>
                          </div>
                          <div className="min-w-0 rounded-md border border-border bg-card px-3 py-2">
                            <p className="text-xs text-muted-foreground">{t('table.citAmount')}</p>
                            <p
                              className="mt-0.5 break-words font-mono text-sm font-semibold text-foreground tabular-nums"
                              data-testid="fct-subtotal-cit"
                            >
                              {f.money(filteredSubtotals.citAmountVnd, 'VND')}
                            </p>
                          </div>
                          <div className="min-w-0 rounded-md border border-border bg-card px-3 py-2">
                            <p className="text-xs text-muted-foreground">{t('table.totalTax')}</p>
                            <p
                              className="mt-0.5 break-words font-mono text-sm font-semibold text-foreground tabular-nums"
                              data-testid="fct-subtotal-total"
                            >
                              {f.money(filteredSubtotals.totalTaxVnd, 'VND')}
                            </p>
                          </div>
                        </div>
                      </div>
                    </div>

                    {visibleAssessments.length === 0 ? (
                      <Card className="p-6 text-center" data-testid="fct-filtered-empty">
                        <p className="text-sm font-medium text-foreground">{t('filters.emptyTitle')}</p>
                        <p className="mt-1 text-xs text-muted-foreground">{t('filters.emptyHint')}</p>
                        <div className="mt-3 flex justify-center">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={handleResetFilters}
                            data-testid="fct-filtered-empty-reset"
                          >
                            {t('filters.resetAction')}
                          </Button>
                        </div>
                      </Card>
                    ) : (
                      <div className="accounting-table-region accounting-stacked-cv">
                        <DataTable head={assessmentHead} numeric={[4, 5, 6, 7]} stacked>
                          {visibleAssessments.map((row) => (
                            <TableRow key={row.id} data-testid={`fct-row-${row.id}`}>
                              <TableCell className="min-w-0">
                                <div className="min-w-0 break-words font-medium text-foreground">
                                  {row.partyName ?? t('table.unnamedContractor')}
                                </div>
                                {row.invoiceNumber && (
                                  <div className="break-words text-xs text-muted-foreground tabular-nums">
                                    {row.invoiceSeries ? `${row.invoiceSeries}-` : ''}
                                    {row.invoiceNumber}
                                    {row.invoiceDate ? ` · ${f.date(row.invoiceDate)}` : ''}
                                  </div>
                                )}
                              </TableCell>
                              <TableCell data-label={t('table.mode')}>
                                <Badge variant="outline" className="font-mono text-xs uppercase">
                                  {row.contractMode}
                                </Badge>
                              </TableCell>
                              <TableCell data-label={t('table.category')} className="min-w-0 break-words text-xs text-foreground">
                                {t(`categories.${row.serviceCategory}`)}
                              </TableCell>
                              <TableCell data-label={t('table.rates')} className="whitespace-nowrap font-mono text-xs tabular-nums">
                                {formatPercentRate(row.vatRate)} / {formatPercentRate(row.citRate)}
                              </TableCell>
                              <TableCell data-label={t('table.baseVnd')} className="whitespace-nowrap text-right font-mono tabular-nums">
                                {f.money(row.baseVnd, 'VND')}
                              </TableCell>
                              <TableCell data-label={t('table.vatAmount')} className="whitespace-nowrap text-right font-mono tabular-nums">
                                {f.money(row.vatAmountVnd, 'VND')}
                              </TableCell>
                              <TableCell data-label={t('table.citAmount')} className="whitespace-nowrap text-right font-mono tabular-nums">
                                {f.money(row.citAmountVnd, 'VND')}
                              </TableCell>
                              <TableCell data-label={t('table.totalTax')} className="whitespace-nowrap text-right font-mono font-semibold tabular-nums">
                                {f.money(row.totalTaxVnd, 'VND')}
                              </TableCell>
                              <TableCell data-label={t('table.status')}>
                                <Badge variant={statusBadgeVariant(row.status)} className="accounting-status-badge" data-testid={`fct-status-${row.id}`}>
                                  {t(`statuses.${row.status}`)}
                                </Badge>
                              </TableCell>
                              <TableCell data-label={t('table.actions')}>
                                {row.status === 'draft' ? (
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      className="min-h-11"
                                      disabled={!orgMatchesSlug}
                                      onClick={() => handleOpenEdit(row)}
                                      data-testid={`fct-edit-${row.id}`}
                                    >
                                      {t('table.editAction')}
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="default"
                                      className="min-h-11"
                                      disabled={!orgMatchesSlug}
                                      loading={postProposalMutation.isPending && postTarget?.id === row.id}
                                      onClick={() => setPostTarget(row)}
                                      data-testid={`fct-post-${row.id}`}
                                    >
                                      {t('table.postR3Action')}
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      className="min-h-11 text-destructive"
                                      disabled={!orgMatchesSlug}
                                      loading={voidMutation.isPending && voidTarget?.id === row.id}
                                      onClick={() => setVoidTarget(row)}
                                      data-testid={`fct-void-${row.id}`}
                                    >
                                      {t('table.voidAction')}
                                    </Button>
                                  </div>
                                ) : row.status === 'posted' ? (
                                  <Link
                                    to="/$slug/journal"
                                    params={{ slug }}
                                    className="inline-flex min-h-11 items-center rounded-sm text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    data-testid={`fct-journal-link-${row.id}`}
                                  >
                                    {t('table.viewJournal')}
                                  </Link>
                                ) : (
                                  <span className="text-xs text-muted-foreground">-</span>
                                )}
                              </TableCell>
                            </TableRow>
                          ))}
                        </DataTable>
                      </div>
                    )}
                  </>
                )}
              </section>
            </TabsContent>

            {/* Tab 2: Exports & eTax Receipt Archive (returnKind: 'fct_01_ntnn') */}
            <TabsContent value="filing" className="accounting-entry-reveal space-y-4">
              <Card className="p-4" data-testid="fct-export-strip">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">{t('exports.stripTitle')}</h2>
                    <p className="mt-0.5 text-xs text-muted-foreground">{t('exports.stripHint')}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      disabled={!orgMatchesSlug}
                      loading={exportXlsx.isPending}
                      onClick={() => exportXlsx.mutate()}
                      data-testid="fct-filing-export-xlsx"
                    >
                      {t('exports.downloadXlsx')}
                    </Button>
                    <Button
                      type="button"
                      variant="default"
                      className="min-h-11"
                      disabled={!orgMatchesSlug}
                      loading={exportXml.isPending}
                      onClick={() => exportXml.mutate()}
                      data-testid="fct-filing-export-xml"
                    >
                      {t('exports.downloadXml')}
                    </Button>
                  </div>
                </div>
              </Card>

              <Card className="accounting-below-fold p-4" data-testid="fct-receipt-panel">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">{t('filing.title')}</h3>
                    <p className="mt-0.5 text-xs text-muted-foreground">{t('filing.subtitle')}</p>
                  </div>
                  <Badge variant={report.filingLifecycle === 'receipt_stored' ? 'default' : 'outline'} className="accounting-status-badge">
                    {t(`filing.status.${report.filingLifecycle}`)}
                  </Badge>
                </div>

                {report.receipt && (
                  <div
                    className="accounting-panel-reveal mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 p-3"
                    data-testid="fct-stored-receipt"
                  >
                    <div className="space-y-0.5 text-xs">
                      <p className="font-medium text-foreground">{report.receipt.fileName}</p>
                      <p className="text-muted-foreground tabular-nums">
                        {t('filing.submittedOnLine', { date: f.date(report.receipt.submittedOn) })}
                        {report.receipt.receiptNumber ? ` · #${report.receipt.receiptNumber}` : ''}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11"
                      loading={downloadingReceipt}
                      onClick={() => void handleDownloadReceipt(report.receipt!.receiptId)}
                      data-testid="fct-download-receipt"
                    >
                      <NavIcon name="portalList" className="mr-1.5 size-4" />
                      {t('filing.downloadReceipt')}
                    </Button>
                  </div>
                )}

                {receiptDownloadErr && (
                  <div className="mt-2">
                    <ErrorText>{receiptDownloadErr}</ErrorText>
                  </div>
                )}

                {!canFile ? (
                  <p className="mt-3 text-xs text-muted-foreground" data-testid="fct-receipt-no-permission">
                    {t('filing.noPermission')}
                  </p>
                ) : (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (
                        !orgMatchesSlug ||
                        !canFile ||
                        (!uploadedPrefill && (!selectedFile || !computedSha256)) ||
                        hashing ||
                        recordReceiptMutation.isPending
                      ) {
                        return;
                      }
                      recordReceiptMutation.mutate(activeScopeRef.current);
                    }}
                    className="mt-4 space-y-3 border-t border-border pt-4"
                    data-testid="fct-receipt-upload-form"
                  >
                    {receiptNotice && <Notice>{receiptNotice}</Notice>}
                    {fileError && <ErrorText>{fileError}</ErrorText>}
                    {recordReceiptMutation.isError && <ErrorText>{errorMessage(recordReceiptMutation.error)}</ErrorText>}

                    <GntReceiptAutoPrefill
                      canFile={canFile}
                      slug={slug}
                      legalEntityId={activeEntityId}
                      resetKey={`${period}:${manualPickCount}`}
                      parsedResult={gntParsed}
                      onPrefilled={handleFctGntPrefilled}
                      onClear={handleClearFctGntPrefill}
                      testIdPrefix="fct-gnt-prefill"
                    />

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <label className="block text-xs font-medium text-foreground">
                        <span>{t('filing.fileLabel')}</span>
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept=".pdf,.xml,application/pdf,application/xml,text/xml"
                          onChange={(e) => void handleReceiptFileChange(e.target.files?.[0] ?? null)}
                          className="mt-1 block min-h-11 w-full rounded-md border border-input bg-background px-2.5 py-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          data-testid="fct-receipt-file-input"
                        />
                      </label>

                      <label className="block text-xs font-medium text-foreground">
                        <span>{t('filing.receiptNumberLabel')}</span>
                        <Input
                          value={receiptNumber}
                          maxLength={120}
                          placeholder={t('filing.receiptNumberPlaceholder')}
                          onChange={(e) => setReceiptNumber(e.target.value)}
                          className="mt-1 min-h-11"
                          data-testid="fct-receipt-number"
                        />
                      </label>

                      <div className="block text-xs font-medium text-foreground">
                        <label htmlFor="fct-receipt-submitted-on">{t('filing.submittedOnLabel')}</label>
                        <DateInput
                          id="fct-receipt-submitted-on"
                          value={submittedOn}
                          onChange={setSubmittedOn}
                          className="mt-1 w-full"
                          inputClassName="min-h-11"
                          data-testid="fct-receipt-submitted-on"
                        />
                      </div>
                    </div>

                    <div className="flex justify-end">
                      <Button
                        type="submit"
                        className="min-h-11"
                        disabled={(!uploadedPrefill && (!selectedFile || !computedSha256)) || hashing}
                        loading={recordReceiptMutation.isPending}
                        data-testid="fct-receipt-submit"
                      >
                        {t('filing.uploadAction')}
                      </Button>
                    </div>
                  </form>
                )}
              </Card>
            </TabsContent>
          </Tabs>
        </>
      )}

      {/* ConfirmDialog: Void Draft */}
      <ConfirmDialog
        open={orgMatchesSlug && voidTarget !== null}
        onOpenChange={(open) => {
          if (!open) setVoidTarget(null);
        }}
        destructive
        title={t('dialogs.voidTitle')}
        description={t('dialogs.voidDescription', {
          contractor: voidTarget?.partyName ?? t('table.unnamedContractor'),
          total: voidTarget ? f.money(voidTarget.totalTaxVnd, 'VND') : '0',
        })}
        confirm={t('dialogs.voidConfirm')}
        onConfirm={() => {
          if (!orgMatchesSlug || !voidTarget) return;
          voidMutation.mutate({ assessmentId: voidTarget.id, scopeKey: activeScopeRef.current });
        }}
      />

      {/* ConfirmDialog: Submit R3 Journal Voucher Posting Proposal */}
      <ConfirmDialog
        open={orgMatchesSlug && postTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPostTarget(null);
        }}
        title={t('dialogs.postTitle')}
        description={t('dialogs.postDescription', {
          contractor: postTarget?.partyName ?? t('table.unnamedContractor'),
          total: postTarget ? f.money(postTarget.totalTaxVnd, 'VND') : '0',
          date: postingDate.length === 10 ? f.date(postingDate) : postingDate,
        })}
        confirm={t('dialogs.postConfirm')}
        onConfirm={() => {
          if (!orgMatchesSlug || !postTarget) return;
          postProposalMutation.mutate({
            assessmentId: postTarget.id,
            postingDate,
            scopeKey: activeScopeRef.current,
          });
        }}
      />
    </PageCanvas>
  );
}
