// SPDX-License-Identifier: AGPL-3.0-only
// Bank bulk-salary file export panel for an approved payroll run (#2532, #2893, #2897, #8139 S20-3).
// Non-custodial: builds the export file for the accountant to upload to the bank, shows zero-PII readiness counts,
// supports 1-click VN bank presets (VCB/TCB/BIDV/MB), saved templates, and same-bank vs interbank (all_employees) scope.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_VN_BANK_PRESETS,
  HR_VN_BANK_PRESET_CODES,
  type HrBankFileScope,
  type HrBankFileSummary,
  type HrBankTemplate,
  type HrVnBankPresetCode,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { BankSelect } from './bank-select.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { ErrorText, LoadError, Notice } from './ui.tsx';
import { apiFetch, errorMessage, isStepUpRequired, orpc } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

export type BankFileLayoutChoice =
  | { kind: 'generic' }
  | { kind: 'preset'; preset: HrVnBankPresetCode }
  | { kind: 'template'; templateId: string };

export function buildBankFileDownloadUrl(params: {
  runId: string;
  bank: string;
  scope: HrBankFileScope;
  layout: BankFileLayoutChoice;
}): string {
  const query = new URLSearchParams({
    bank: params.bank,
    scope: params.scope,
  });
  if (params.layout.kind === 'preset') {
    query.set('preset', params.layout.preset);
  } else if (params.layout.kind === 'template') {
    query.set('template', params.layout.templateId);
  }
  return `/api/payroll-bank-file/${encodeURIComponent(params.runId)}.xlsx?${query.toString()}`;
}

export function HrBankExportPanel({
  runId,
  month,
  legalEntityId,
  summaryOverride,
  templatesOverride,
}: {
  runId: string;
  month: string;
  legalEntityId: string;
  summaryOverride?: HrBankFileSummary | undefined;
  templatesOverride?: HrBankTemplate[] | undefined;
}) {
  const t = useTranslations('hrPayroll');
  const [trackedRunId, setTrackedRunId] = useState(runId);
  const [bank, setBank] = useState('');
  const [scope, setScope] = useState<HrBankFileScope>('same_bank');
  const [layout, setLayout] = useState<BankFileLayoutChoice>({ kind: 'generic' });
  const [downloadedFile, setDownloadedFile] = useState<string | null>(null);

  if (trackedRunId !== runId) {
    setTrackedRunId(runId);
    setDownloadedFile(null);
  }

  const templatesQuery = useQuery({
    ...orpc.hr.payroll.bankTemplates.list.queryOptions({ input: { legalEntityId } }),
    enabled: templatesOverride === undefined,
  });
  const summaryQuery = useQuery({
    ...orpc.hr.payroll.bankFileSummary.queryOptions({ input: { runId } }),
    ...ONCE,
    enabled: summaryOverride === undefined,
  });

  const templates = templatesOverride ?? templatesQuery.data ?? [];
  const summary = summaryOverride ?? summaryQuery.data;

  const download = useMutation({
    onMutate: () => setDownloadedFile(null),
    mutationFn: async () => {
      const urlPath = buildBankFileDownloadUrl({ runId, bank, scope, layout });
      const response = await apiFetch(urlPath);
      const filename =
        scope === 'all_employees'
          ? t('bankFileNameAll', { month, bank: bank.toLowerCase() })
          : t('bankFileName', { month, bank: bank.toLowerCase() });
      const blobUrl = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(blobUrl);
      return filename;
    },
    onSuccess: (filename) => setDownloadedFile(filename),
  });

  const stepUp = isStepUpRequired(download.error);
  const activeTemplate =
    layout.kind === 'template' ? templates.find((item) => item.id === layout.templateId) : undefined;
  const hasMissingInfo =
    summary !== undefined && (summary.missingAccountCount > 0 || summary.missingBankCount > 0);

  const selectPreset = (code: HrVnBankPresetCode) => {
    setDownloadedFile(null);
    if (layout.kind === 'preset' && layout.preset === code) {
      setLayout({ kind: 'generic' });
      return;
    }
    setLayout({ kind: 'preset', preset: code });
    setBank(HR_VN_BANK_PRESETS[code].bankCode);
  };

  return (
    <Card
      id="hr-payroll-bank-file"
      tabIndex={-1}
      padding="md"
      className="mt-6 block outline-none print:hidden"
      aria-label={t('bankFileTitle')}
      data-testid="hr-bank-file"
    >
      <h3 className="mb-1 text-sm font-semibold">{t('bankFileTitle')}</h3>
      <p className="mb-3 text-sm text-muted-foreground" data-testid="hr-bank-file-hint">
        {t('bankFileHint')}
      </p>

      {summaryQuery.error && summaryOverride === undefined && (
        <div className="mb-3">
          <LoadError
            error={summaryQuery.error}
            refetch={summaryQuery.refetch}
            isFetching={summaryQuery.isFetching}
          />
        </div>
      )}

      {summary && (
        <div className="mb-4 space-y-2 rounded-lg border bg-muted/40 p-3" data-testid="hr-bank-file-summary">
          <p className="text-xs font-medium text-foreground">
            {summary.totalPayablePeople === 0
              ? t('bankFileSummaryZero')
              : t('bankFileSummaryTitle', { count: String(summary.totalPayablePeople) })}
          </p>
          {summary.byBank.length > 0 && (
            <div className="flex flex-wrap gap-2" data-testid="hr-bank-file-by-bank">
              {summary.byBank.map((item) => (
                <button
                  key={item.bankCode}
                  type="button"
                  onClick={() => {
                    setBank(item.bankCode);
                    setDownloadedFile(null);
                  }}
                  className="inline-flex min-h-11 items-center rounded-md border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                  data-testid={`hr-bank-chip-${item.bankCode}`}
                >
                  <Badge variant={bank === item.bankCode ? 'brand' : 'secondary'} className="mr-1.5">
                    {item.bankCode}
                  </Badge>
                  <span>{t('bankFileBankChip', { bank: item.bankShortName, count: String(item.count) })}</span>
                </button>
              ))}
            </div>
          )}
          {hasMissingInfo && (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive"
              data-testid="hr-bank-file-missing-alert"
            >
              {summary.missingAccountCount > 0 && summary.missingBankCount > 0
                ? t('bankFileMissingAlert', {
                    accountMissing: String(summary.missingAccountCount),
                    bankMissing: String(summary.missingBankCount),
                  })
                : summary.missingAccountCount > 0
                  ? t('bankFileMissingAccountOnly', { count: String(summary.missingAccountCount) })
                  : t('bankFileMissingBankOnly', { count: String(summary.missingBankCount) })}
            </div>
          )}
        </div>
      )}

      {templatesQuery.error && templatesOverride === undefined && (
        <div className="mb-3">
          <LoadError
            error={templatesQuery.error}
            refetch={templatesQuery.refetch}
            isFetching={templatesQuery.isFetching}
          />
        </div>
      )}

      <div className="mb-4 space-y-2">
        <p className="text-xs font-medium text-foreground">{t('bankFileScopeLabel')}</p>
        <div className="flex flex-wrap gap-2" data-testid="hr-bank-scope">
          <Button
            type="button"
            variant={scope === 'same_bank' ? 'default' : 'outline'}
            size="sm"
            className="min-h-11"
            aria-pressed={scope === 'same_bank'}
            onClick={() => {
              setScope('same_bank');
              setDownloadedFile(null);
            }}
            data-testid="hr-bank-scope-same-bank"
          >
            {t('bankFileScopeSameBank')}
          </Button>
          <Button
            type="button"
            variant={scope === 'all_employees' ? 'default' : 'outline'}
            size="sm"
            className="min-h-11"
            aria-pressed={scope === 'all_employees'}
            onClick={() => {
              setScope('all_employees');
              setDownloadedFile(null);
            }}
            data-testid="hr-bank-scope-all-employees"
          >
            {t('bankFileScopeAllEmployees')}
          </Button>
        </div>
        {scope === 'all_employees' && (
          <p className="text-xs text-muted-foreground" data-testid="hr-bank-scope-all-hint">
            {t('bankFileScopeAllHint')}
          </p>
        )}
      </div>

      <div className="mb-4 space-y-2">
        <p className="text-xs font-medium text-foreground">{t('bankFilePresetLabel')}</p>
        <div className="flex flex-wrap gap-2" data-testid="hr-bank-preset-buttons">
          {HR_VN_BANK_PRESET_CODES.map((code) => {
            const active = layout.kind === 'preset' && layout.preset === code;
            return (
              <Button
                key={code}
                type="button"
                variant={active ? 'default' : 'outline'}
                size="sm"
                className="min-h-11"
                aria-pressed={active}
                onClick={() => selectPreset(code)}
                data-testid={`hr-bank-preset-${code}`}
              >
                {HR_VN_BANK_PRESETS[code].defaultName}
              </Button>
            );
          })}
          <Button
            type="button"
            variant={layout.kind === 'generic' ? 'secondary' : 'ghost'}
            size="sm"
            className="min-h-11"
            aria-pressed={layout.kind === 'generic'}
            onClick={() => {
              setLayout({ kind: 'generic' });
              setDownloadedFile(null);
            }}
            data-testid="hr-bank-preset-generic"
          >
            {t('bankFilePresetGeneric')}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="hr-bank-name">{t('bankFileBank')}</Label>
          <BankSelect
            id="hr-bank-name"
            value={bank}
            onChange={(nextBank) => {
              setBank(nextBank);
              setDownloadedFile(null);
            }}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-bank-template">{t('bankFileTemplate')}</Label>
          <NativeSelect
            id="hr-bank-template"
            className={PHONE_TARGET}
            value={layout.kind === 'template' ? layout.templateId : ''}
            onChange={(e) => {
              const nextId = e.target.value;
              setLayout(nextId === '' ? { kind: 'generic' } : { kind: 'template', templateId: nextId });
              setDownloadedFile(null);
            }}
            data-testid="hr-bank-template-select"
          >
            <NativeSelectOption value="">{t('bankFileTemplateGeneric')}</NativeSelectOption>
            {templates.map((template) => (
              <NativeSelectOption key={template.id} value={template.id}>
                {template.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <Button
          variant="outline"
          className="min-h-11"
          loading={download.isPending}
          disabled={bank === ''}
          onClick={() => download.mutate()}
          data-testid="hr-bank-file-download"
        >
          {t('bankFileDownload')}
        </Button>
      </div>

      <p className="mt-2 text-xs text-muted-foreground" data-testid="hr-bank-layout-active">
        {layout.kind === 'preset'
          ? t('bankFileLayoutActivePreset', {
              preset: HR_VN_BANK_PRESETS[layout.preset].defaultName,
              bank: bank || HR_VN_BANK_PRESETS[layout.preset].bankCode,
            })
          : layout.kind === 'template' && activeTemplate
            ? t('bankFileLayoutActiveTemplate', { name: activeTemplate.name })
            : t('bankFileLayoutActiveGeneric')}
      </p>

      {stepUp && (
        <StepUpPrompt
          action={t('bankFileStepUp')}
          onVerified={() => download.mutate()}
          onCancel={() => download.reset()}
        />
      )}
      {download.error && !stepUp && <ErrorText>{errorMessage(download.error)}</ErrorText>}
      {downloadedFile && (
        <div className="mt-3" data-testid="hr-bank-file-notice">
          <Notice>{t('bankFileDownloaded', { filename: downloadedFile })}</Notice>
        </div>
      )}
    </Card>
  );
}
