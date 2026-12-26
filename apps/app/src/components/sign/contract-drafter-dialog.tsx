// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese SME Starter Contract Drafter modal (Soan hop dong mau, #3822, #6668):
// supports 6 built-in starter contracts (Service Agreement, Office & House Lease, Mutual NDA, Acceptance Minutes,
// Liquidation Minutes, Freelancer Contract), offline A4 PDF generation when AI is off, Vy 1-sentence brief pre-fill
// with deterministic org/CRM fallback, and optional metered Vy clause proposals shown under tainted 'De xuat' badges.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SIGN_CONTRACT_CURRENCIES,
  SIGN_STARTER_TEMPLATE_KINDS,
  type SignClauseSnippetRecord,
  type SignContractCurrency,
  type SignContractDraftVariables,
  type SignDrafterPrefillFromBriefResult,
  type SignStarterTemplateKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiMeter } from '../ai-meter.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage, getCurrentOrg, orpc, queryClient } from '../../lib/api.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { signApi, uploadSignPdf } from '../../lib/sign-api.ts';
import {
  base64ToPdfBytes,
  buildOfflineStarterContractPdfBytes,
  neutralizeClientContractText,
  normalizeStarterDecimalValue,
} from '../../lib/sign-starter-pdf.ts';
import { toast } from '../../lib/toast.ts';
import type { SignCrmAutofillContact } from '../../lib/sign-crm-autofill.ts';
import {
  SIGN_NUMBERING_DEFAULT_SETTINGS,
  SIGN_STARTER_KIND_CODE,
  buildNumberRegister,
  fetchNumberingEnvelopes,
  findNumberConflicts,
  loadNumberingSettings,
  numberingVisibilityLimited,
  numberingYearFor,
  suggestNextContractNumber,
  titleWithContractNumber,
} from '../../lib/sign-contract-numbering.ts';
import { useSignViewerRole } from '../../lib/sign-viewer-role.ts';
import { CrmPartyAutofillBar } from './crm-party-autofill-bar.tsx';
import { MstLookupChip } from './mst-lookup-chip.tsx';

interface EditableClauseDraft {
  localId: string;
  heading: string;
  body: string;
  proposedByAi: boolean;
}

type ContractDrafterCrmContactOption = SignCrmAutofillContact;

type DrafterCategoryFilter = 'all' | 'commercial' | 'internal_team';

const INTERNAL_TEAM_TEMPLATE_KINDS: ReadonlySet<SignStarterTemplateKind> = new Set([
  'internal_advance_request',
  'employee_asset_handover',
  'internal_employee_nda',
  'company_handbook_ack',
  'internal_signing_auth',
]);

const DRAFTER_CATEGORY_ORDER: readonly DrafterCategoryFilter[] = ['all', 'commercial', 'internal_team'];

function drafterCategoryLabelKey(
  category: DrafterCategoryFilter,
): 'categoryAll' | 'categoryCommercial' | 'categoryInternalTeam' {
  switch (category) {
    case 'all':
      return 'categoryAll';
    case 'commercial':
      return 'categoryCommercial';
    case 'internal_team':
      return 'categoryInternalTeam';
  }
}

export interface ContractDrafterDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialKind?: SignStarterTemplateKind | undefined;
  defaultPartyAName?: string | undefined;
  orgSlug?: string | undefined;
  hasWriterRole?: boolean | undefined;
  crmContacts?: readonly ContractDrafterCrmContactOption[] | undefined;
  onEnvelopeCreated?: ((envelopeId: string) => void) | undefined;
  onTemplateCreated?: ((templateId: string) => void) | undefined;
}

function defaultTodayIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function triggerPdfDownload(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ContractDrafterDialog({
  open,
  onOpenChange,
  initialKind,
  defaultPartyAName = '',
  orgSlug,
  hasWriterRole = true,
  crmContacts: crmContactsProp,
  onEnvelopeCreated,
  onTemplateCreated,
}: ContractDrafterDialogProps) {
  const t = useTranslations('sign.drafter');
  const tClause = useTranslations('sign.clauseLibrary');
  const tNumbering = useTranslations('sign.numbering');
  const common = useTranslations('common');
  const locale = useLocale();

  const [categoryFilter, setCategoryFilter] = useState<DrafterCategoryFilter>('all');
  const [templateKind, setTemplateKind] = useState<SignStarterTemplateKind>(initialKind ?? 'service_agreement');
  const [contractNumber, setContractNumber] = useState('');
  const [partyAName, setPartyAName] = useState(defaultPartyAName);
  const [partyATaxCode, setPartyATaxCode] = useState('');
  const [partyAAddress, setPartyAAddress] = useState('');
  const [partyARep, setPartyARep] = useState('');

  const [partyBName, setPartyBName] = useState('');
  const [partyBTaxCode, setPartyBTaxCode] = useState('');
  const [partyBAddress, setPartyBAddress] = useState('');
  const [partyBRep, setPartyBRep] = useState('');

  const [scopeSummary, setScopeSummary] = useState('');
  const [contractValue, setContractValue] = useState('');
  const [currency, setCurrency] = useState<SignContractCurrency>('VND');
  const [effectiveDate, setEffectiveDate] = useState(defaultTodayIso);
  const [expiryDate, setExpiryDate] = useState('');

  const [vyBrief, setVyBrief] = useState('');
  const [selectedCrmContactId, setSelectedCrmContactId] = useState('');
  const [prefillNotice, setPrefillNotice] = useState<string | null>(null);
  const [aiSuggestedKeys, setAiSuggestedKeys] = useState<ReadonlySet<string>>(() => new Set());

  const [vyInstructions, setVyInstructions] = useState('');
  const [vyAiNotice, setVyAiNotice] = useState<string | null>(null);
  const [customClauses, setCustomClauses] = useState<EditableClauseDraft[]>([]);
  const [formError, setFormError] = useState<string | null>(null);

  const wasOpenRef = useRef(false);
  const lastDefaultPartyARef = useRef(defaultPartyAName);
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (justOpened) {
      setCategoryFilter('all');
      if (initialKind) {
        setTemplateKind(initialKind);
      }
      if (!partyAName.trim() || partyAName === lastDefaultPartyARef.current) {
        setPartyAName(defaultPartyAName);
      }
      lastDefaultPartyARef.current = defaultPartyAName;
      setPrefillNotice(null);
      setAiSuggestedKeys(new Set());
      setFormError(null);
    }
  }, [open, initialKind, defaultPartyAName, partyAName]);

  const hasOrgAppsOrpc = Boolean(
    (orpc as { org?: { apps?: { queryOptions?: (args?: unknown) => unknown } } }).org?.apps?.queryOptions,
  );
  const orgAppsQuery = useQuery(
    hasOrgAppsOrpc && !crmContactsProp
      ? {
          ...orpc.org.apps.queryOptions(),
          enabled: open,
          staleTime: 60_000,
        }
      : {
          queryKey: ['sign', 'drafter', 'org-apps', 'noop'],
          queryFn: async () => ({ apps: [] as Array<{ id: string; effective: boolean }> }),
          enabled: false,
        },
  );
  const crmEnabled = Boolean(
    crmContactsProp || orgAppsQuery.data?.apps?.find((a) => a.id === 'crm')?.effective === true,
  );
  const hasCrmContactsOrpc = Boolean(
    (orpc as { crm?: { contacts?: { list?: { queryOptions?: (args: unknown) => unknown } } } }).crm?.contacts?.list
      ?.queryOptions,
  );
  const crmContactsQuery = useQuery(
    hasCrmContactsOrpc && !crmContactsProp
      ? {
          ...orpc.crm.contacts.list.queryOptions({ input: { limit: 50 } }),
          enabled: open && crmEnabled,
          staleTime: 60_000,
        }
      : {
          queryKey: ['sign', 'drafter', 'crm-contacts', 'noop'],
          queryFn: async () => ({ items: [] as ContractDrafterCrmContactOption[] }),
          enabled: false,
        },
  );
  const crmContacts: readonly ContractDrafterCrmContactOption[] =
    crmContactsProp ?? (crmContactsQuery.data?.items ?? []);

  const effectiveOrgSlug = orgSlug ?? getCurrentOrg() ?? '';
  // Members who are not owner or admin read a filtered list (HR contracts others created are hidden), so the
  // suggested number may collide with one they cannot see (#8485).
  const numberingLimited = numberingVisibilityLimited(useSignViewerRole(effectiveOrgSlug, open));
  const clauseSnippetsQuery = useQuery({
    queryKey: ['sign', 'clause-snippets', 'drafter-picker', effectiveOrgSlug],
    queryFn: () => signApi.listClauseSnippets({}),
    enabled: open,
    staleTime: 30_000,
  });

  const canWriteClauseLibrary = hasWriterRole && (clauseSnippetsQuery.data?.canManage ?? true);

  // Contract number register (Slice 78, #8473): the next number for this kind and year, read from the
  // envelope titles through the existing list API. A suggestion only: the person keeps or edits it.
  const numberingQuery = useQuery({
    queryKey: ['sign', 'numbering', 'envelopes', effectiveOrgSlug],
    queryFn: async () => fetchNumberingEnvelopes((input) => signApi.listEnvelopes(input)),
    enabled: open && hasWriterRole,
    staleTime: 30_000,
    retry: false,
  });
  // Re-read each time the dialog opens, so a pattern changed in the register drawer applies.
  const numberingSettings = useMemo(
    () => (open ? loadNumberingSettings(effectiveOrgSlug) : SIGN_NUMBERING_DEFAULT_SETTINGS),
    [effectiveOrgSlug, open],
  );
  const numberRegister = useMemo(
    () => buildNumberRegister(numberingQuery.data?.items ?? [], numberingSettings.pattern),
    [numberingQuery.data?.items, numberingSettings.pattern],
  );
  const numberingYear = numberingYearFor(effectiveDate);
  const nextContractNumber = numberingQuery.data
    ? suggestNextContractNumber(
        numberRegister,
        {
          kind: SIGN_STARTER_KIND_CODE[templateKind],
          year: numberingYear,
          org: numberingSettings.orgCode,
        },
        numberingSettings.pattern,
      )
    : null;
  const suggestedContractNumber = nextContractNumber?.number ?? null;
  // The kind already used the last number this year: no suggestion, a hint instead (#8552).
  const contractNumberAtCap = Boolean(numberingQuery.data) && nextContractNumber === null;
  const contractNumberConflict = contractNumber.trim()
    ? (findNumberConflicts(numberRegister, contractNumber.trim(), numberingSettings.pattern)[0] ?? null)
    : null;
  const sortedClauseSnippets = useMemo(() => {
    const items = clauseSnippetsQuery.data?.items ?? [];
    return items.toSorted((a, b) => {
      const aMatch = a.templateKinds.includes(templateKind) ? 1 : 0;
      const bMatch = b.templateKinds.includes(templateKind) ? 1 : 0;
      return bMatch - aMatch;
    });
  }, [clauseSnippetsQuery.data?.items, templateKind]);

  const seedClauseLibraryMutation = useMutation({
    mutationFn: () => signApi.seedDefaultClauseSnippets(),
    onSuccess: async (res) => {
      await queryClient.invalidateQueries({ queryKey: ['sign', 'clause-snippets'] });
      if (res.insertedCount > 0) {
        toast(tClause('seededToast', { count: String(res.insertedCount) }));
      } else {
        toast(tClause('seededAlreadyToast'));
      }
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const [savingClauseLocalId, setSavingClauseLocalId] = useState<string | null>(null);
  const saveClauseToLibraryMutation = useMutation({
    mutationFn: async (clause: EditableClauseDraft) => {
      setSavingClauseLocalId(clause.localId);
      return signApi.upsertClauseSnippet({
        title: clause.heading.trim(),
        category: 'custom',
        body: clause.body.trim(),
        templateKinds: [templateKind],
      });
    },
    onSuccess: async () => {
      setSavingClauseLocalId(null);
      await queryClient.invalidateQueries({ queryKey: ['sign', 'clause-snippets'] });
      toast(tClause('savedToLibraryToast'));
    },
    onError: (err) => {
      setSavingClauseLocalId(null);
      setFormError(errorMessage(err));
    },
  });

  const insertClauseFromLibrary = (snippet: SignClauseSnippetRecord) => {
    if (customClauses.length >= 15) {
      setFormError(tClause('pickerMaxClausesReached'));
      return;
    }
    setFormError(null);
    setCustomClauses((prev) => [
      ...prev,
      {
        localId: `library-clause-${snippet.id}-${Date.now()}`,
        heading: snippet.title,
        body: snippet.body,
        proposedByAi: false,
      },
    ]);
    toast(tClause('pickerInsertedToast'));
  };

  const clearSuggestedKey = (key: string) => {
    setAiSuggestedKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  };

  const renderSuggestedBadge = (key: string) =>
    aiSuggestedKeys.has(key) ? (
      <Badge variant="secondary" data-testid={`drafter-suggested-badge-${key}`}>
        {t('proposalBadge')}
      </Badge>
    ) : null;

  const filteredTemplateKinds = useMemo(() => {
    if (categoryFilter === 'internal_team') {
      return SIGN_STARTER_TEMPLATE_KINDS.filter((kind) => INTERNAL_TEAM_TEMPLATE_KINDS.has(kind));
    }
    if (categoryFilter === 'commercial') {
      return SIGN_STARTER_TEMPLATE_KINDS.filter((kind) => !INTERNAL_TEAM_TEMPLATE_KINDS.has(kind));
    }
    return SIGN_STARTER_TEMPLATE_KINDS;
  }, [categoryFilter]);

  const handleCategoryChange = (nextCategory: DrafterCategoryFilter) => {
    setCategoryFilter(nextCategory);
    const nextKinds =
      nextCategory === 'internal_team'
        ? SIGN_STARTER_TEMPLATE_KINDS.filter((kind) => INTERNAL_TEAM_TEMPLATE_KINDS.has(kind))
        : nextCategory === 'commercial'
          ? SIGN_STARTER_TEMPLATE_KINDS.filter((kind) => !INTERNAL_TEAM_TEMPLATE_KINDS.has(kind))
          : SIGN_STARTER_TEMPLATE_KINDS;
    if (nextKinds.length > 0 && !nextKinds.includes(templateKind)) {
      setTemplateKind(nextKinds[0]!);
    }
  };

  const applyPrefillResult = (res: SignDrafterPrefillFromBriefResult) => {
    const vars = res.variables;
    if (vars.templateKind && SIGN_STARTER_TEMPLATE_KINDS.includes(vars.templateKind)) {
      const prefilledKind = vars.templateKind;
      setTemplateKind(prefilledKind);
      if (
        (categoryFilter === 'internal_team' && !INTERNAL_TEAM_TEMPLATE_KINDS.has(prefilledKind)) ||
        (categoryFilter === 'commercial' && INTERNAL_TEAM_TEMPLATE_KINDS.has(prefilledKind))
      ) {
        setCategoryFilter('all');
      }
    }
    if (vars.contractNumber) setContractNumber(vars.contractNumber);
    if (vars.partyA) {
      if (vars.partyA.name) setPartyAName(vars.partyA.name);
      if (vars.partyA.taxCode) setPartyATaxCode(vars.partyA.taxCode);
      if (vars.partyA.address) setPartyAAddress(vars.partyA.address);
      if (vars.partyA.representative) setPartyARep(vars.partyA.representative);
    }
    if (vars.partyB) {
      if (vars.partyB.name) setPartyBName(vars.partyB.name);
      if (vars.partyB.taxCode) setPartyBTaxCode(vars.partyB.taxCode);
      if (vars.partyB.address) setPartyBAddress(vars.partyB.address);
      if (vars.partyB.representative) setPartyBRep(vars.partyB.representative);
    }
    if (vars.scopeSummary) setScopeSummary(vars.scopeSummary);
    if (vars.contractValue) setContractValue(vars.contractValue);
    if (vars.currency) setCurrency(vars.currency);
    if (vars.effectiveDate && /^\d{4}-\d{2}-\d{2}$/.test(vars.effectiveDate)) {
      setEffectiveDate(vars.effectiveDate);
    }
    if (vars.expiryDate && /^\d{4}-\d{2}-\d{2}$/.test(vars.expiryDate)) {
      setExpiryDate(vars.expiryDate);
    }
    if (res.customClauses.length > 0) {
      setCustomClauses((prev) => [
        ...prev,
        ...res.customClauses.map((clause, idx) => ({
          localId: `vy-prefill-clause-${Date.now()}-${idx}`,
          heading: clause.heading,
          body: clause.body,
          proposedByAi: res.status === 'ok',
        })),
      ]);
    }
    setAiSuggestedKeys(new Set(res.aiSuggestedKeys));
    if (res.status === 'off' || res.status === 'budget') {
      setPrefillNotice(res.summary || t('vyPrefillAiOffNotice'));
    } else {
      setPrefillNotice(res.summary || t('vyPrefillAppliedNotice'));
    }
  };

  const prefillFromBriefMutation = useMutation({
    mutationFn: async (mode: 'vy' | 'deterministic') => {
      setFormError(null);
      const language: 'vi' | 'en' = locale.toLowerCase().startsWith('en') ? 'en' : 'vi';
      try {
        return await signApi.prefillFromBrief({
          kind: templateKind,
          ...(mode === 'vy' && vyBrief.trim() ? { brief: vyBrief.trim() } : {}),
          ...(selectedCrmContactId ? { crmContactId: selectedCrmContactId } : {}),
          language,
        });
      } catch (err) {
        if (mode === 'deterministic') {
          const pickedContact = crmContacts.find((c) => c.id === selectedCrmContactId) ?? null;
          return {
            status: 'fallback' as const,
            tainted: true as const,
            variables: {
              templateKind,
              ...(defaultPartyAName ? { partyA: { name: defaultPartyAName } } : {}),
              ...(pickedContact
                ? {
                    partyB: {
                      name: pickedContact.name,
                      ...(pickedContact.taxCode ? { taxCode: pickedContact.taxCode } : {}),
                    },
                  }
                : {}),
            },
            customClauses: [],
            aiSuggestedKeys: [],
            summary: t('vyPrefillAiOffNotice'),
          };
        }
        throw err;
      }
    },
    onSuccess: (res) => {
      applyPrefillResult(res);
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const buildValidatedVariables = (): SignContractDraftVariables | null => {
    setFormError(null);
    const cleanA = neutralizeClientContractText(partyAName);
    const cleanB = neutralizeClientContractText(partyBName);
    const cleanScope = neutralizeClientContractText(scopeSummary);
    const cleanEffective = effectiveDate.trim();
    if (!cleanA || !cleanB || !cleanScope || !/^\d{4}-\d{2}-\d{2}$/.test(cleanEffective)) {
      setFormError(t('validationRequiredError'));
      return null;
    }

    let normalizedVal: string | null = null;
    if (contractValue.trim()) {
      normalizedVal = normalizeStarterDecimalValue(contractValue);
      if (normalizedVal === null) {
        setFormError(t('invalidValueError'));
        return null;
      }
    }

    const cleanExpiry = expiryDate.trim() && /^\d{4}-\d{2}-\d{2}$/.test(expiryDate.trim()) ? expiryDate.trim() : null;

    return {
      templateKind,
      contractNumber: contractNumber.trim() ? neutralizeClientContractText(contractNumber) : null,
      partyA: {
        name: cleanA,
        taxCode: partyATaxCode.trim() ? neutralizeClientContractText(partyATaxCode) : null,
        address: partyAAddress.trim() ? neutralizeClientContractText(partyAAddress) : null,
        representative: partyARep.trim() ? neutralizeClientContractText(partyARep) : null,
      },
      partyB: {
        name: cleanB,
        taxCode: partyBTaxCode.trim() ? neutralizeClientContractText(partyBTaxCode) : null,
        address: partyBAddress.trim() ? neutralizeClientContractText(partyBAddress) : null,
        representative: partyBRep.trim() ? neutralizeClientContractText(partyBRep) : null,
      },
      scopeSummary: cleanScope,
      contractValue: normalizedVal,
      currency,
      effectiveDate: cleanEffective,
      expiryDate: cleanExpiry,
      customClauses: customClauses
        .filter((c) => c.heading.trim().length > 0 && c.body.trim().length > 0)
        .map((c) => ({
          heading: neutralizeClientContractText(c.heading),
          body: neutralizeClientContractText(c.body),
          proposedByAi: c.proposedByAi,
        })),
    };
  };

  const renderPdfWithOfflineFallback = async (
    variables: SignContractDraftVariables,
  ): Promise<{ title: string; filename: string; bytes: Uint8Array }> => {
    try {
      const rendered = await signApi.renderStarterContractPdf(variables);
      return {
        title: rendered.title,
        filename: rendered.filename,
        bytes: base64ToPdfBytes(rendered.pdfBase64),
      };
    } catch {
      const fallbackTitle = `${t(`kinds.${variables.templateKind}`)} - ${variables.partyB.name}`.slice(0, 280);
      const fallbackFilename = `${variables.templateKind.replace(/_/g, '-')}-${variables.effectiveDate}.pdf`;
      return {
        title: fallbackTitle,
        filename: fallbackFilename,
        bytes: buildOfflineStarterContractPdfBytes(variables),
      };
    }
  };

  const proposeClausesMutation = useMutation({
    mutationFn: async () => {
      const variables = buildValidatedVariables();
      if (!variables) return null;
      if (!vyInstructions.trim()) return null;
      return signApi.proposeContractClauses({
        variables,
        instructions: vyInstructions.trim(),
      });
    },
    onSuccess: (res) => {
      if (!res) return;
      if (res.ai === 'off' || res.ai === 'budget') {
        setVyAiNotice(t('vyAiOffNotice'));
        return;
      }
      setVyAiNotice(res.summaryNote ?? null);
      if (res.proposedClauses.length > 0) {
        setCustomClauses((prev) => [
          ...prev,
          ...res.proposedClauses.map((clause, idx) => ({
            localId: `vy-clause-${Date.now()}-${idx}`,
            heading: clause.heading,
            body: clause.body,
            proposedByAi: true,
          })),
        ]);
      }
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const downloadMutation = useMutation({
    mutationFn: async () => {
      const variables = buildValidatedVariables();
      if (!variables) return null;
      return renderPdfWithOfflineFallback(variables);
    },
    onSuccess: (rendered) => {
      if (!rendered) return;
      triggerPdfDownload(rendered.bytes, rendered.filename);
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const createTargetMutation = useMutation({
    mutationFn: async (target: 'envelope' | 'template') => {
      const variables = buildValidatedVariables();
      if (!variables) return null;
      const rendered = await renderPdfWithOfflineFallback(variables);
      const copy = new Uint8Array(rendered.bytes.byteLength);
      copy.set(rendered.bytes);
      const pdfFile = new File([copy], rendered.filename, { type: 'application/pdf' });
      const uploaded = await uploadSignPdf(pdfFile);

      if (target === 'envelope') {
        const created = await signApi.createEnvelope({
          // The number goes in front of the title so the contract number register can read it back.
          title: titleWithContractNumber(rendered.title, variables.contractNumber ?? ''),
          routingMode: 'parallel',
          sourceFileId: uploaded.fileId,
        });
        return { kind: 'envelope' as const, id: created.envelopeId };
      }

      const createdTpl = await signApi.createTemplate({
        title: rendered.title,
        routingMode: 'parallel',
        sourceFileId: uploaded.fileId,
      });
      return { kind: 'template' as const, id: createdTpl.templateId };
    },
    onSuccess: (res) => {
      if (!res) return;
      onOpenChange(false);
      if (res.kind === 'envelope') {
        // The new number is taken now: the next suggestion and the register must read it back.
        void queryClient.invalidateQueries({ queryKey: ['sign', 'numbering'] });
        toast(t('createdEnvelopeToast'));
        onEnvelopeCreated?.(res.id);
      } else {
        toast(t('createdTemplateToast'));
        onTemplateCreated?.(res.id);
      }
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl" closeLabel={common('close')}>
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-xs">
          {formError ? <ErrorText>{formError}</ErrorText> : null}

          <div
            className="space-y-2.5 rounded-md border border-dashed border-proposal bg-proposal/10 p-3"
            data-testid="drafter-vy-brief-section"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold text-foreground">{t('vyBriefHeading')}</p>
              <AiMeter module="sign" />
            </div>
            <p className="text-muted-foreground">{t('vyBriefHint')}</p>
            <div className="space-y-1">
              <Label htmlFor="drafter-vy-brief-input">{t('vyBriefLabel')}</Label>
              <Textarea
                id="drafter-vy-brief-input"
                rows={2}
                placeholder={t('vyBriefPlaceholder')}
                value={vyBrief}
                onChange={(e) => setVyBrief(e.target.value)}
                data-testid="drafter-vy-brief-input"
              />
            </div>
            {crmContacts.length > 0 ? (
              <div className="space-y-1">
                <Label htmlFor="drafter-crm-contact-select">{t('crmContactLabel')}</Label>
                <NativeSelect
                  id="drafter-crm-contact-select"
                  value={selectedCrmContactId}
                  className="min-h-11 w-full"
                  onChange={(e) => setSelectedCrmContactId(e.target.value)}
                  data-testid="drafter-crm-contact-select"
                >
                  <NativeSelectOption value="">{t('crmContactNone')}</NativeSelectOption>
                  {crmContacts.map((contact) => (
                    <NativeSelectOption key={contact.id} value={contact.id}>
                      {contact.taxCode ? `${contact.name} (${contact.taxCode})` : contact.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <AiActionButton
                aiModule="sign"
                type="button"
                size="sm"
                className="min-h-11"
                disabled={!vyBrief.trim() && !selectedCrmContactId}
                loading={prefillFromBriefMutation.isPending}
                onClick={() => prefillFromBriefMutation.mutate('vy')}
                data-testid="drafter-vy-prefill-btn"
              >
                {prefillFromBriefMutation.isPending ? t('vyPrefillingButton') : t('vyPrefillButton')}
              </AiActionButton>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                loading={prefillFromBriefMutation.isPending}
                onClick={() => prefillFromBriefMutation.mutate('deterministic')}
                data-testid="drafter-deterministic-prefill-btn"
              >
                {t('deterministicPrefillButton')}
              </Button>
            </div>
            {prefillNotice ? (
              <p
                className="rounded bg-card px-2.5 py-1.5 text-muted-foreground"
                data-testid="drafter-vy-prefill-notice"
              >
                {prefillNotice}
              </p>
            ) : null}
          </div>

          <div
            className="flex flex-wrap gap-1.5"
            role="group"
            aria-label={t('categoryFilterLabel')}
            data-testid="drafter-category-bar"
          >
            {DRAFTER_CATEGORY_ORDER.map((cat) => (
              <Button
                key={cat}
                type="button"
                size="sm"
                variant={categoryFilter === cat ? 'default' : 'outline'}
                className="min-h-11 shrink-0 md:min-h-9"
                aria-pressed={categoryFilter === cat}
                onClick={() => handleCategoryChange(cat)}
                data-testid={`drafter-category-${cat}`}
              >
                {t(drafterCategoryLabelKey(cat))}
              </Button>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="drafter-template-kind">{t('templateKindLabel')}</Label>
              <NativeSelect
                id="drafter-template-kind"
                value={templateKind}
                className="min-h-11 w-full"
                onChange={(e) => setTemplateKind(e.target.value as SignStarterTemplateKind)}
                data-testid="drafter-template-kind-select"
              >
                {filteredTemplateKinds.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {t(`kinds.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="drafter-contract-number">{t('contractNumberLabel')}</Label>
              <Input
                id="drafter-contract-number"
                value={contractNumber}
                className="min-h-11"
                placeholder={suggestedContractNumber ?? undefined}
                aria-describedby={suggestedContractNumber ? 'drafter-contract-number-hint' : undefined}
                onChange={(e) => setContractNumber(e.target.value)}
                data-testid="drafter-contract-number-input"
              />
              {suggestedContractNumber ? (
                <div
                  className="flex flex-wrap items-center gap-2 text-muted-foreground"
                  data-testid="drafter-contract-number-suggestion"
                >
                  <span id="drafter-contract-number-hint">
                    {tNumbering('suggestedHint', { number: suggestedContractNumber })}
                  </span>
                  {contractNumber.trim() !== suggestedContractNumber ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11"
                      onClick={() => setContractNumber(suggestedContractNumber)}
                      data-testid="drafter-contract-number-suggest"
                    >
                      {tNumbering('useSuggested')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {contractNumberAtCap ? (
                <p className="text-muted-foreground" data-testid="drafter-contract-number-cap">
                  {tNumbering('seqCapHint', {
                    kind: SIGN_STARTER_KIND_CODE[templateKind],
                    year: String(numberingYear),
                  })}
                </p>
              ) : null}
              <div role="status" aria-live="polite">
                {contractNumberConflict ? (
                  <p className="text-warning" data-testid="drafter-contract-number-duplicate">
                    {tNumbering('duplicateWarning', { title: contractNumberConflict.title })}
                  </p>
                ) : null}
              </div>
              {contractNumber.trim() ? (
                <p className="text-muted-foreground">{tNumbering('numberInTitleHint')}</p>
              ) : null}
              {numberingQuery.data?.truncated ? (
                <p className="text-muted-foreground" data-testid="drafter-contract-number-truncated">
                  {tNumbering('truncatedHint')}
                </p>
              ) : null}
              {numberingLimited && suggestedContractNumber ? (
                <p className="text-muted-foreground" data-testid="drafter-contract-number-visibility">
                  {tNumbering('visibilityHint')}
                </p>
              ) : null}
            </div>
          </div>

          <CrmPartyAutofillBar
            open={open}
            crmEnabled={crmEnabled}
            crmContacts={crmContacts}
            selectedCrmContactId={selectedCrmContactId}
            partyBTaxCode={partyBTaxCode}
            defaultPartyAName={defaultPartyAName}
            onSelectCrmContactId={setSelectedCrmContactId}
            onFillPartyA={(fields) => {
              if (fields.name) setPartyAName(fields.name);
              if (fields.taxCode) setPartyATaxCode(fields.taxCode);
              if (fields.address) setPartyAAddress(fields.address);
              if (fields.representative) setPartyARep(fields.representative);
            }}
            onFillPartyB={(fields) => {
              setPartyBName(fields.name);
              setPartyBTaxCode(fields.taxCode);
              setPartyBAddress(fields.address);
              setPartyBRep(fields.representative);
              clearSuggestedKey('partyB.name');
            }}
          />

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-2 rounded-md border bg-muted/20 p-3">
              <p className="font-semibold text-foreground">{t('partyAHeading')}</p>
              <div className="space-y-1">
                <Label htmlFor="drafter-party-a-name">{t('partyNameLabel')}</Label>
                <Input
                  id="drafter-party-a-name"
                  value={partyAName}
                  className="min-h-11"
                  onChange={(e) => setPartyAName(e.target.value)}
                  data-testid="drafter-party-a-name"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="drafter-party-a-tax">{t('partyTaxCodeLabel')}</Label>
                <Input
                  id="drafter-party-a-tax"
                  value={partyATaxCode}
                  className="min-h-11"
                  onChange={(e) => setPartyATaxCode(e.target.value)}
                />
                <MstLookupChip
                  taxCode={partyATaxCode}
                  currentName={partyAName}
                  currentAddress={partyAAddress}
                  testIdPrefix="drafter-party-a-mst"
                  onApply={(fields) => {
                    setPartyATaxCode(fields.normalizedTaxCode);
                    if (fields.legalName !== undefined) setPartyAName(fields.legalName);
                    if (fields.address !== undefined) setPartyAAddress(fields.address);
                  }}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="drafter-party-a-address">{t('partyAddressLabel')}</Label>
                <Input
                  id="drafter-party-a-address"
                  value={partyAAddress}
                  className="min-h-11"
                  onChange={(e) => setPartyAAddress(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="drafter-party-a-rep">{t('partyRepLabel')}</Label>
                <Input
                  id="drafter-party-a-rep"
                  value={partyARep}
                  className="min-h-11"
                  onChange={(e) => setPartyARep(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-2 rounded-md border bg-muted/20 p-3">
              <p className="font-semibold text-foreground">{t('partyBHeading')}</p>
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Label htmlFor="drafter-party-b-name">{t('partyNameLabel')}</Label>
                  {renderSuggestedBadge('partyB.name')}
                </div>
                <Input
                  id="drafter-party-b-name"
                  value={partyBName}
                  className="min-h-11"
                  onChange={(e) => {
                    setPartyBName(e.target.value);
                    clearSuggestedKey('partyB.name');
                  }}
                  data-testid="drafter-party-b-name"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="drafter-party-b-tax">{t('partyTaxCodeLabel')}</Label>
                <Input
                  id="drafter-party-b-tax"
                  value={partyBTaxCode}
                  className="min-h-11"
                  onChange={(e) => setPartyBTaxCode(e.target.value)}
                />
                <MstLookupChip
                  taxCode={partyBTaxCode}
                  currentName={partyBName}
                  currentAddress={partyBAddress}
                  testIdPrefix="drafter-party-b-mst"
                  onApply={(fields) => {
                    setPartyBTaxCode(fields.normalizedTaxCode);
                    if (fields.legalName !== undefined) {
                      setPartyBName(fields.legalName);
                      clearSuggestedKey('partyB.name');
                    }
                    if (fields.address !== undefined) setPartyBAddress(fields.address);
                  }}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="drafter-party-b-address">{t('partyAddressLabel')}</Label>
                <Input
                  id="drafter-party-b-address"
                  value={partyBAddress}
                  className="min-h-11"
                  onChange={(e) => setPartyBAddress(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="drafter-party-b-rep">{t('partyRepLabel')}</Label>
                <Input
                  id="drafter-party-b-rep"
                  value={partyBRep}
                  className="min-h-11"
                  onChange={(e) => setPartyBRep(e.target.value)}
                />
              </div>
            </div>
          </div>

          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Label htmlFor="drafter-scope-summary">{t('scopeLabel')}</Label>
              {renderSuggestedBadge('scopeSummary')}
            </div>
            <Textarea
              id="drafter-scope-summary"
              rows={3}
              value={scopeSummary}
              onChange={(e) => {
                setScopeSummary(e.target.value);
                clearSuggestedKey('scopeSummary');
              }}
              data-testid="drafter-scope-summary"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <div className="space-y-1 sm:col-span-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Label htmlFor="drafter-contract-value">{t('valueLabel')}</Label>
                {renderSuggestedBadge('contractValue')}
              </div>
              <Input
                id="drafter-contract-value"
                inputMode="decimal"
                placeholder="15000000"
                value={contractValue}
                className="min-h-11"
                onChange={(e) => {
                  setContractValue(e.target.value);
                  clearSuggestedKey('contractValue');
                }}
                data-testid="drafter-contract-value"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="drafter-currency">{t('currencyLabel')}</Label>
              <NativeSelect
                id="drafter-currency"
                value={currency}
                className="min-h-11 w-full"
                onChange={(e) => setCurrency(e.target.value as SignContractCurrency)}
              >
                {SIGN_CONTRACT_CURRENCIES.map((cur) => (
                  <NativeSelectOption key={cur} value={cur}>
                    {cur}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="drafter-effective-date">{t('effectiveDateLabel')}</Label>
              <Input
                id="drafter-effective-date"
                type="date"
                value={effectiveDate}
                className="min-h-11"
                onChange={(e) => setEffectiveDate(e.target.value)}
                data-testid="drafter-effective-date"
              />
            </div>
          </div>

          <div className="space-y-1 sm:max-w-xs">
            <Label htmlFor="drafter-expiry-date">{t('expiryDateLabel')}</Label>
            <Input
              id="drafter-expiry-date"
              type="date"
              value={expiryDate}
              className="min-h-11"
              onChange={(e) => setExpiryDate(e.target.value)}
            />
          </div>

          <div className="space-y-2 rounded-md border border-dashed border-proposal bg-proposal/10 p-3">
            <AiMeter module="sign" />
            <div className="space-y-1">
              <Label htmlFor="drafter-vy-instructions">{t('vyPromptLabel')}</Label>
              <Textarea
                id="drafter-vy-instructions"
                rows={2}
                placeholder={t('vyPromptPlaceholder')}
                value={vyInstructions}
                onChange={(e) => setVyInstructions(e.target.value)}
                data-testid="drafter-vy-instructions"
              />
            </div>
            <AiActionButton
              aiModule="sign"
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              disabled={!vyInstructions.trim()}
              loading={proposeClausesMutation.isPending}
              onClick={() => proposeClausesMutation.mutate()}
              data-testid="drafter-vy-propose-btn"
            >
              {proposeClausesMutation.isPending ? t('vyProposingButton') : t('vyProposeButton')}
            </AiActionButton>
            {vyAiNotice ? (
              <p className="rounded bg-card px-2.5 py-1.5 text-muted-foreground" data-testid="drafter-vy-notice">
                {vyAiNotice}
              </p>
            ) : null}
          </div>

          <div
            className="space-y-2 rounded-md border bg-muted/20 p-3"
            data-testid="drafter-clause-library-picker"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-foreground">{tClause('pickerTitle')}</span>
              {sortedClauseSnippets.length === 0 && canWriteClauseLibrary ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  loading={seedClauseLibraryMutation.isPending}
                  onClick={() => seedClauseLibraryMutation.mutate()}
                  data-testid="drafter-clause-library-seed-btn"
                >
                  {seedClauseLibraryMutation.isPending
                    ? tClause('seedingDefaultsButton')
                    : tClause('seedDefaultsButton')}
                </Button>
              ) : null}
            </div>
            {sortedClauseSnippets.length === 0 ? (
              <p className="text-muted-foreground">{tClause('pickerEmpty')}</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {sortedClauseSnippets.slice(0, 12).map((snippet) => (
                  <Button
                    key={snippet.id}
                    type="button"
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11 h-auto py-1 text-left"
                    disabled={customClauses.length >= 15}
                    onClick={() => insertClauseFromLibrary(snippet)}
                    data-testid={`drafter-clause-library-insert-${snippet.id}`}
                  >
                    + {snippet.title}
                  </Button>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-2 border-t pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-foreground">{t('customClausesHeading')}</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                disabled={customClauses.length >= 15}
                onClick={() =>
                  setCustomClauses((prev) => [
                    ...prev,
                    { localId: `manual-clause-${Date.now()}-${prev.length}`, heading: '', body: '', proposedByAi: false },
                  ])
                }
                data-testid="drafter-add-clause-btn"
              >
                {t('addClauseButton')}
              </Button>
            </div>

            {customClauses.map((clause, idx) => (
              <div
                key={clause.localId}
                className="space-y-2 rounded-md border bg-card p-2.5"
                data-testid={`drafter-clause-item-${idx}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium text-foreground">#{idx + 1}</span>
                    {clause.proposedByAi ? <Badge variant="secondary">{t('proposalBadge')}</Badge> : null}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {canWriteClauseLibrary ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="max-md:min-h-11"
                        disabled={!clause.heading.trim() || !clause.body.trim() || saveClauseToLibraryMutation.isPending}
                        loading={saveClauseToLibraryMutation.isPending && savingClauseLocalId === clause.localId}
                        onClick={() => saveClauseToLibraryMutation.mutate(clause)}
                        data-testid={`drafter-save-clause-to-library-${idx}`}
                      >
                        {tClause('saveToLibraryButton')}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 text-destructive"
                      onClick={() => setCustomClauses((prev) => prev.filter((it) => it.localId !== clause.localId))}
                    >
                      {t('removeClauseButton')}
                    </Button>
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`drafter-clause-heading-${idx}`}>{t('clauseHeadingLabel')}</Label>
                  <Input
                    id={`drafter-clause-heading-${idx}`}
                    value={clause.heading}
                    className="min-h-11"
                    onChange={(e) => {
                      const val = e.target.value;
                      setCustomClauses((prev) =>
                        prev.map((it) => (it.localId === clause.localId ? { ...it, heading: val } : it)),
                      );
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`drafter-clause-body-${idx}`}>{t('clauseBodyLabel')}</Label>
                  <Textarea
                    id={`drafter-clause-body-${idx}`}
                    rows={3}
                    value={clause.body}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCustomClauses((prev) =>
                        prev.map((it) => (it.localId === clause.localId ? { ...it, body: val } : it)),
                      );
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        <DialogFooter className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            loading={downloadMutation.isPending}
            onClick={() => downloadMutation.mutate()}
            data-testid="drafter-download-pdf-btn"
          >
            {t('downloadPdfButton')}
          </Button>
          {onTemplateCreated ? (
            <Button
              type="button"
              variant="secondary"
              className="min-h-11"
              loading={createTargetMutation.isPending}
              onClick={() => createTargetMutation.mutate('template')}
              data-testid="drafter-create-template-btn"
            >
              {t('createTemplateButton')}
            </Button>
          ) : null}
          {onEnvelopeCreated ? (
            <Button
              type="button"
              className="min-h-11"
              loading={createTargetMutation.isPending}
              onClick={() => createTargetMutation.mutate('envelope')}
              data-testid="drafter-create-envelope-btn"
            >
              {t('createEnvelopeButton')}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
