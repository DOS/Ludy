// SPDX-License-Identifier: AGPL-3.0-only
// Partner Pitch Deck & Company Profile 3-column verifiable dossier UI (#9552 Slice 2b):
// - Drag-and-drop or file-picker upload for PDF/DOCX/PPTX -> sandboxed extract + out-of-tx MST/Website probe.
// - Strict 3-column separation: (1) Deck Claims with slide/page citations, (2) Publicly Verified Facts
//   (Vietnam MST, SSRF-safe website probe, and MCP-attached cited research), (3) Unverified Gaps & Meeting Questions.
// - 1-click human-approved "Apply to Company card" writing strictly through Runtime.execute() (verified_at protected).
// - Works 100% with AI off; NO "Hỏi Dy" buttons; semantic tokens only; >= 44px touch targets.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { CrmCompanyDossier, CrmDossierApplyField } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { cn } from '@ludy/ui/lib/utils';
import { ErrorText, Notice } from './ui.tsx';
import { refreshParties } from './party-edit.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { uploadCompanyDossier } from '../lib/company-dossier-upload.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ACCEPT_ATTR =
  '.pdf,.docx,.pptx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.presentationml.presentation';

function isSafeHttpsUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!/^https:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '';
  } catch {
    return false;
  }
}

function makeDossierIdemKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const DEFAULT_SELECTED_FIELDS: Record<CrmDossierApplyField, boolean> = {
  tax_code: true,
  website: true,
  address: true,
};

interface ApplyOption {
  field: CrmDossierApplyField;
  value: string;
}

function collectApplicableFields(dossier: CrmCompanyDossier): ApplyOption[] {
  const out: ApplyOption[] = [];
  const taxCode =
    dossier.publicVerified.mst?.status === 'verified'
      ? dossier.publicVerified.mst.taxCode
      : dossier.publicVerified.mst === null || dossier.publicVerified.mst.status === 'disabled'
        ? dossier.deckClaims.identifiers.taxCodes[0]?.value ?? null
        : null;
  if (taxCode) out.push({ field: 'tax_code', value: taxCode });

  const website =
    dossier.publicVerified.website?.status === 'reachable' && dossier.publicVerified.website.normalizedUrl
      ? dossier.publicVerified.website.normalizedUrl
      : dossier.publicVerified.website === null
        ? dossier.deckClaims.identifiers.websites[0]?.url ?? null
        : null;
  if (website) out.push({ field: 'website', value: website });

  if (dossier.publicVerified.mst?.status === 'verified' && dossier.publicVerified.mst.address) {
    out.push({ field: 'address', value: dossier.publicVerified.mst.address });
  }
  return out;
}

export function CompanyDossierPanel({
  partyId,
  dealId,
  canEdit,
  headingId,
}: {
  partyId?: string | undefined;
  dealId?: string | undefined;
  canEdit: boolean;
  headingId?: string | undefined;
}) {
  const t = useTranslations('contacts.dossier');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const fileInputId = useId();
  const mcpCheckId = useId();
  const overwriteCheckId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [dragActive, setDragActive] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [requestMcpOnUpload, setRequestMcpOnUpload] = useState(false);
  const [selectedFields, setSelectedFields] = useState<Record<CrmDossierApplyField, boolean>>({
    ...DEFAULT_SELECTED_FIELDS,
  });
  const [confirmOverwriteVerified, setConfirmOverwriteVerified] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [skippedNotice, setSkippedNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [researchPollingUntil, setResearchPollingUntil] = useState<number>(0);

  const listQueryInput = useMemo(
    () => ({
      ...(partyId ? { partyId } : {}),
      ...(dealId ? { dealId } : {}),
      limit: 10,
    }),
    [partyId, dealId],
  );

  const dossiersQuery = useQuery({
    ...orpc.crm.dossier.list.queryOptions({ input: listQueryInput }),
    enabled: Boolean(partyId || dealId),
    retry: false,
    refetchInterval: () => (researchPollingUntil > Date.now() ? 10_000 : false),
  });

  const dossiers = dossiersQuery.data?.items ?? [];
  const activeDossier: CrmCompanyDossier | null =
    dossiers.find((d) => d.id === selectedId) ?? dossiers[0] ?? null;

  const targetPartyId = activeDossier?.partyId ?? partyId ?? null;
  const applyOptions = useMemo(
    () => (activeDossier ? collectApplicableFields(activeDossier) : []),
    [activeDossier],
  );

  const invalidateList = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.crm.dossier.list.key() });
  };

  const selectDossier = (id: string) => {
    setSelectedId(id);
    setConfirmOverwriteVerified(false);
    setSelectedFields({ ...DEFAULT_SELECTED_FIELDS });
  };

  const uploadMutation = useMutation({
    mutationFn: async ({
      file,
      requestExternalResearch,
    }: {
      file: File;
      requestExternalResearch: boolean;
    }) => {
      setActionError(null);
      setStatusNotice(null);
      setSkippedNotice(null);
      return uploadCompanyDossier(file, {
        partyId,
        dealId,
        locale: locale === 'en' ? 'en' : 'vi',
        requestExternalResearch,
        idempotencyKey: makeDossierIdemKey('dossier-upload'),
      });
    },
    onSuccess: async (created, variables) => {
      selectDossier(created.id);
      if (variables.requestExternalResearch) {
        setResearchPollingUntil(Date.now() + 60_000);
      }
      await invalidateList();
    },
    onError: (err) => {
      setActionError(errorMessage(err));
    },
  });

  const researchMutation = useMutation({
    mutationFn: async (dossierId: string) => {
      setActionError(null);
      setStatusNotice(null);
      return orpc.crm.dossier.requestResearch.call({
        dossierId,
        idempotencyKey: makeDossierIdemKey('dossier-research'),
      });
    },
    onSuccess: () => {
      setStatusNotice(t('requestResearchDone'));
      setResearchPollingUntil(Date.now() + 60_000);
    },
    onError: (err) => {
      setActionError(errorMessage(err));
    },
  });

  const applyMutation = useMutation({
    mutationFn: async (input: { dossierId: string; partyId: string; fields: CrmDossierApplyField[] }) => {
      setActionError(null);
      setStatusNotice(null);
      setSkippedNotice(null);
      return orpc.crm.dossier.applyToCompany.call({
        dossierId: input.dossierId,
        partyId: input.partyId,
        fields: input.fields,
        confirmOverwriteVerified,
        idempotencyKey: makeDossierIdemKey('dossier-apply'),
      });
    },
    onSuccess: async (res) => {
      if (res.appliedFields.length > 0) {
        setStatusNotice(t('applySuccess', { count: String(res.appliedFields.length) }));
        refreshParties();
      }
      if (res.skippedVerifiedFields.length > 0) {
        setSkippedNotice(t('applySkippedNotice', { count: String(res.skippedVerifiedFields.length) }));
      }
      await invalidateList();
    },
    onError: (err) => {
      setActionError(errorMessage(err));
    },
  });

  const handleFiles = (files: FileList | null) => {
    const file = files?.[0];
    if (!file || uploadMutation.isPending) return;
    uploadMutation.mutate({ file, requestExternalResearch: requestMcpOnUpload });
  };

  const handleApply = () => {
    if (!activeDossier || !targetPartyId) return;
    const chosen = applyOptions
      .map((o) => o.field)
      .filter((field) => selectedFields[field]);
    if (chosen.length === 0) {
      setActionError(t('applyNothingSelected'));
      return;
    }
    applyMutation.mutate({
      dossierId: activeDossier.id,
      partyId: targetPartyId,
      fields: chosen,
    });
  };

  const applyFieldLabel = (field: CrmDossierApplyField): string => {
    if (field === 'tax_code') return t('applyFieldTaxCode');
    if (field === 'website') return t('applyFieldWebsite');
    return t('applyFieldAddress');
  };

  return (
    <section
      aria-labelledby={headingId}
      className="space-y-4"
      data-testid="company-dossier-panel"
    >
      <div className="space-y-1">
        <h3 id={headingId} className="text-sm font-semibold text-foreground">
          {t('title')}
        </h3>
        <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
      </div>

      {canEdit && (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            handleFiles(e.dataTransfer.files);
          }}
          className={cn(
            'rounded-lg border border-dashed p-4 transition-colors',
            dragActive ? 'border-primary bg-accent/40' : 'border-border bg-muted/20',
          )}
          data-testid="dossier-dropzone"
        >
          <input
            id={fileInputId}
            ref={fileInputRef}
            type="file"
            accept={ACCEPT_ATTR}
            tabIndex={-1}
            aria-hidden="true"
            className="sr-only"
            disabled={uploadMutation.isPending}
            onChange={(e) => {
              handleFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">{t('dropHint')}</p>
              <p className="text-xs text-muted-foreground">{t('limitsHint')}</p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={cn(PHONE_TARGET, 'shrink-0')}
              disabled={uploadMutation.isPending}
              onClick={() => fileInputRef.current?.click()}
              data-testid="dossier-upload-btn"
            >
              {uploadMutation.isPending ? t('analyzing') : t('chooseFile')}
            </Button>
          </div>
          <div className="mt-3 flex items-center gap-2">
            <Checkbox
              id={mcpCheckId}
              checked={requestMcpOnUpload}
              onCheckedChange={(v) => setRequestMcpOnUpload(v === true)}
              disabled={uploadMutation.isPending}
              data-testid="dossier-mcp-checkbox"
            />
            <Label htmlFor={mcpCheckId} className="min-h-11 flex items-center text-xs text-muted-foreground cursor-pointer">
              {t('requestMcpOnUpload')}
            </Label>
          </div>
        </div>
      )}

      {actionError && <ErrorText>{actionError}</ErrorText>}
      {statusNotice && <Notice>{statusNotice}</Notice>}
      {skippedNotice && <Notice>{skippedNotice}</Notice>}

      {dossiers.length > 1 && (
        <div className="flex flex-wrap items-center gap-2" aria-label={t('historyLabel')}>
          {dossiers.map((d) => (
            <Button
              key={d.id}
              type="button"
              size="sm"
              variant={activeDossier?.id === d.id ? 'default' : 'outline'}
              className={PHONE_TARGET}
              onClick={() => {
                if (d.id === activeDossier?.id) return;
                selectDossier(d.id);
                setActionError(null);
                setStatusNotice(null);
                setSkippedNotice(null);
              }}
              data-testid={`dossier-history-${d.id}`}
            >
              {d.sourceFilename}
            </Button>
          ))}
        </div>
      )}

      {dossiersQuery.isPending && activeDossier === null ? (
        <p className="text-xs text-muted-foreground" data-testid="dossier-loading">
          {t('loadingHint')}
        </p>
      ) : dossiersQuery.isError && activeDossier === null ? (
        <div className="flex flex-wrap items-center gap-2" data-testid="dossier-error">
          <ErrorText>{errorMessage(dossiersQuery.error)}</ErrorText>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => void dossiersQuery.refetch()}
          >
            {t('retryLoad')}
          </Button>
        </div>
      ) : activeDossier === null ? (
        <p className="text-xs text-muted-foreground" data-testid="dossier-empty">
          {t('emptyHint')}
        </p>
      ) : (
        <div className="space-y-4" data-testid="dossier-result">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{activeDossier.sourceFilename}</span>
            <span>{f.dateTime(activeDossier.createdAt)}</span>
          </div>

          <div className="grid gap-3 lg:grid-cols-3">
            {/* Column 1: Self-reported Deck Claims with page/slide citations */}
            <Card data-testid="dossier-col-claims">
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-sm">{t('col1Title')}</CardTitle>
                  <Badge variant="outline">{t('col1Badge')}</Badge>
                </div>
                {activeDossier.deckClaims.detectedCompanyName && (
                  <CardDescription className="text-xs">
                    {activeDossier.deckClaims.detectedCompanyName}
                  </CardDescription>
                )}
              </CardHeader>
              <CardContent className="space-y-2.5 text-xs">
                {activeDossier.deckClaims.claims.length === 0 ? (
                  <p className="text-muted-foreground">{t('col1Empty')}</p>
                ) : (
                  <ul className="space-y-2">
                    {activeDossier.deckClaims.claims.map((claim, idx) => (
                      <li key={`${claim.page}-${idx}`} className="rounded-md border border-border bg-background p-2.5 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="secondary">{t('pageRef', { page: String(claim.page) })}</Badge>
                          <Badge variant="outline">{t(`topics.${claim.topic}`)}</Badge>
                          {claim.needsVerification && (
                            <Badge variant="destructive">{t('needsVerifyBadge')}</Badge>
                          )}
                        </div>
                        <p className="text-foreground leading-relaxed">{claim.quote}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>

            {/* Column 2: Publicly Verified Facts (Vietnam MST, Website probe, MCP cited research) */}
            <Card data-testid="dossier-col-verified">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">{t('col2Title')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 text-xs">
                {/* Vietnam MST registry block */}
                <div className="rounded-md border border-border bg-background p-2.5 space-y-1" data-testid="dossier-mst-block">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">{t('col2MstTitle')}</span>
                    {activeDossier.publicVerified.mst?.riskLevel === 'warning' && (
                      <Badge variant="destructive">{t('col2MstRiskWarning')}</Badge>
                    )}
                  </div>
                  {activeDossier.publicVerified.mst === null ? (
                    <p className="text-muted-foreground">{t('col2MstNone')}</p>
                  ) : activeDossier.publicVerified.mst.status === 'verified' ? (
                    <div className="space-y-1 text-foreground">
                      <div>
                        <span className="text-muted-foreground">MST: </span>
                        <span className="font-mono">{activeDossier.publicVerified.mst.taxCode}</span>
                      </div>
                      {activeDossier.publicVerified.mst.legalName && (
                        <div className="font-medium">{activeDossier.publicVerified.mst.legalName}</div>
                      )}
                      {activeDossier.publicVerified.mst.address && (
                        <div className="text-muted-foreground">{activeDossier.publicVerified.mst.address}</div>
                      )}
                      {activeDossier.publicVerified.mst.operatingStatus && (
                        <div>
                          <Badge variant={activeDossier.publicVerified.mst.riskLevel === 'warning' ? 'destructive' : 'secondary'}>
                            {activeDossier.publicVerified.mst.operatingStatus}
                          </Badge>
                        </div>
                      )}
                    </div>
                  ) : activeDossier.publicVerified.mst.status === 'disabled' ? (
                    <p className="text-muted-foreground">{t('col2MstDisabled')}</p>
                  ) : activeDossier.publicVerified.mst.status === 'not_found' ? (
                    <p className="text-muted-foreground">
                      {t('col2MstNotFound', { taxCode: activeDossier.publicVerified.mst.taxCode })}
                    </p>
                  ) : activeDossier.publicVerified.mst.status === 'household_skipped' ? (
                    <p className="text-muted-foreground">{t('col2MstHousehold')}</p>
                  ) : (
                    <p className="text-muted-foreground">
                      {t('col2MstError', { taxCode: activeDossier.publicVerified.mst.taxCode })}
                    </p>
                  )}
                </div>

                {/* SSRF-safe public Website probe block */}
                <div className="rounded-md border border-border bg-background p-2.5 space-y-1" data-testid="dossier-website-block">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">{t('col2WebsiteTitle')}</span>
                    {activeDossier.publicVerified.website && (
                      <Badge variant={activeDossier.publicVerified.website.status === 'reachable' ? 'secondary' : 'outline'}>
                        {activeDossier.publicVerified.website.status === 'reachable'
                          ? t('col2WebsiteReachable')
                          : t('col2WebsiteUnreachable', { status: activeDossier.publicVerified.website.status })}
                      </Badge>
                    )}
                  </div>
                  {activeDossier.publicVerified.website === null ? (
                    <p className="text-muted-foreground">{t('col2WebsiteNone')}</p>
                  ) : (
                    <div className="space-y-1">
                      {isSafeHttpsUrl(activeDossier.publicVerified.website.normalizedUrl) ? (
                        <a
                          href={activeDossier.publicVerified.website.normalizedUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center max-md:min-h-11 break-all text-link underline"
                        >
                          {activeDossier.publicVerified.website.normalizedUrl}
                        </a>
                      ) : (
                        <span className="break-all text-foreground">
                          {activeDossier.publicVerified.website.domain || activeDossier.publicVerified.website.normalizedUrl}
                        </span>
                      )}
                      {activeDossier.publicVerified.website.title && (
                        <p className="font-medium text-foreground">{activeDossier.publicVerified.website.title}</p>
                      )}
                      {activeDossier.publicVerified.website.description && (
                        <p className="text-muted-foreground">{activeDossier.publicVerified.website.description}</p>
                      )}
                    </div>
                  )}
                </div>

                {/* External MCP cited research block */}
                <div className="rounded-md border border-border bg-background p-2.5 space-y-2" data-testid="dossier-mcp-block">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">{t('col2McpTitle')}</span>
                    {activeDossier.publicVerified.mcpResearch.length > 0 && (
                      <Badge variant="outline">{t('col2McpTaintedBadge')}</Badge>
                    )}
                  </div>
                  {activeDossier.publicVerified.mcpResearch.length === 0 ? (
                    <p className="text-muted-foreground">{t('col2McpEmpty')}</p>
                  ) : (
                    <ul className="space-y-2">
                      {activeDossier.publicVerified.mcpResearch.map((item) => (
                        <li key={item.id} className="rounded border border-border/70 p-2 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="outline">{t(`categories.${item.category}`)}</Badge>
                            {item.publishedOn && (
                              <span className="text-muted-foreground">{item.publishedOn}</span>
                            )}
                          </div>
                          <p className="font-medium text-foreground">{item.title}</p>
                          <p className="text-muted-foreground">{item.summary}</p>
                          {isSafeHttpsUrl(item.sourceUrl) ? (
                            <a
                              href={item.sourceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center max-md:min-h-11 break-all text-link underline"
                            >
                              {item.sourceName}
                            </a>
                          ) : (
                            <span className="text-muted-foreground">{item.sourceName}</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {canEdit && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={cn(PHONE_TARGET, 'w-full')}
                      disabled={researchMutation.isPending}
                      onClick={() => researchMutation.mutate(activeDossier.id)}
                      data-testid="dossier-request-research-btn"
                    >
                      {t('requestResearchBtn')}
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>

            {/* Column 3: Unverified Gaps & Suggested Meeting Questions */}
            <Card data-testid="dossier-col-gaps">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">{t('col3Title')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 text-xs">
                <div
                  className="rounded-md border border-border bg-muted/40 p-2.5 text-muted-foreground"
                  data-testid="dossier-sme-disclosure"
                >
                  {activeDossier.unverifiedAndQuestions.smeDisclosure}
                </div>

                {activeDossier.unverifiedAndQuestions.gaps.length > 0 && (
                  <div className="space-y-1.5">
                    <h4 className="font-medium text-foreground">{t('col3GapsTitle')}</h4>
                    <ul className="space-y-1.5">
                      {activeDossier.unverifiedAndQuestions.gaps.map((gap) => (
                        <li key={gap.code} className="rounded-md border border-border bg-background p-2 text-foreground">
                          {gap.reason}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {activeDossier.unverifiedAndQuestions.questions.length > 0 && (
                  <div className="space-y-1.5">
                    <h4 className="font-medium text-foreground">{t('col3QuestionsTitle')}</h4>
                    <ol className="list-decimal space-y-1.5 pl-4 text-foreground">
                      {activeDossier.unverifiedAndQuestions.questions.map((q, idx) => (
                        <li key={`${q.topic}-${idx}`} className="leading-relaxed">
                          {q.text}
                        </li>
                      ))}
                    </ol>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {/* 1-click human-approved Apply to Company Card */}
          {canEdit && targetPartyId && applyOptions.length > 0 && (
            <Card data-testid="dossier-apply-card">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">{t('applyTitle')}</CardTitle>
                <CardDescription className="text-xs">{t('applyHint')}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid gap-2 sm:grid-cols-3">
                  {applyOptions.map((opt) => {
                    const cbId = `${overwriteCheckId}-${opt.field}`;
                    return (
                      <div key={opt.field} className="flex items-start gap-2 rounded-md border border-border p-2.5">
                        <Checkbox
                          id={cbId}
                          checked={selectedFields[opt.field]}
                          onCheckedChange={(v) =>
                            setSelectedFields((prev) => ({ ...prev, [opt.field]: v === true }))
                          }
                          data-testid={`dossier-field-${opt.field}`}
                        />
                        <Label htmlFor={cbId} className="min-h-11 flex flex-col justify-center gap-0.5 text-xs cursor-pointer">
                          <span className="font-medium text-foreground">{applyFieldLabel(opt.field)}</span>
                          <span className="break-all text-muted-foreground">{opt.value}</span>
                        </Label>
                      </div>
                    );
                  })}
                </div>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id={overwriteCheckId}
                      checked={confirmOverwriteVerified}
                      onCheckedChange={(v) => setConfirmOverwriteVerified(v === true)}
                      data-testid="dossier-overwrite-checkbox"
                    />
                    <Label htmlFor={overwriteCheckId} className="min-h-11 flex items-center text-xs text-muted-foreground cursor-pointer">
                      {t('applyOverwriteLabel')}
                    </Label>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    className={PHONE_TARGET}
                    disabled={applyMutation.isPending}
                    onClick={handleApply}
                    data-testid="dossier-apply-btn"
                  >
                    {t('applyBtn')}
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </section>
  );
}
