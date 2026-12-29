// SPDX-License-Identifier: AGPL-3.0-only
// Slide-over drawer for built-in Excel export presets (MISA SME, Fast Accounting, Bravo, Smart Pro, EasyBooks)
// and org-scoped custom export templates (Wave 66c, Refs #7990, #7895; Wave 33-1, Refs #13538).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  CANONICAL_VOUCHER_FIELD_KEYS,
  EXPORT_TEMPLATE_DATE_FORMATS,
  EXPORT_TEMPLATE_MAX_COLUMNS,
  EXPORT_TEMPLATE_VOUCHER_KINDS,
  type CanonicalVoucherFieldKey,
  type ExportTemplate,
  type ExportTemplateColumn,
  type ExportTemplateDateFormat,
  type ExportTemplatePreset,
  type ExportTemplateSuggestResult,
  type ExportTemplateVoucherKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ExportLifecycleGuardBanner, isEinvoiceLifecycleExportBlockedError } from './finance/export-lifecycle-guard-banner.tsx';
import { ErrorText, RowsSkeleton } from './ui.tsx';
import { apiFetch, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { createSuggestGuard } from '../lib/export-template-suggest-guard.ts';
import { exportQuery } from '../lib/legal-entity-choice.ts';

export interface ExportTemplateDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  voucherKind: ExportTemplateVoucherKind;
  canManage: boolean;
  legalEntityId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

interface DraftTemplate {
  id: string | null;
  name: string;
  voucherKind: ExportTemplateVoucherKind;
  sheetName: string;
  dateFormat: ExportTemplateDateFormat;
  columns: ExportTemplateColumn[];
}

const FIELD_LABEL_KEY = {
  entryDate: 'entryDate',
  voucherNo: 'voucherNo',
  description: 'description',
  'invoice.series': 'invoice_series',
  'invoice.number': 'invoice_number',
  'invoice.date': 'invoice_date',
  'party.code': 'party_code',
  'party.name': 'party_name',
  'party.taxCode': 'party_taxCode',
  'party.address': 'party_address',
  personName: 'personName',
  'line.lineNo': 'line_lineNo',
  'line.itemCode': 'line_itemCode',
  'line.description': 'line_description',
  'line.unit': 'line_unit',
  'line.quantity': 'line_quantity',
  'line.unitPrice': 'line_unitPrice',
  'line.amount': 'line_amount',
  'line.debitAccount': 'line_debitAccount',
  'line.creditAccount': 'line_creditAccount',
  'vat.code': 'vat_code',
  'vat.otherRate': 'vat_otherRate',
  vatAmount: 'vatAmount',
  vatAccount: 'vatAccount',
  static: 'static',
} as const satisfies Record<CanonicalVoucherFieldKey, string>;

function emptyDraft(voucherKind: ExportTemplateVoucherKind): DraftTemplate {
  return {
    id: null,
    name: '',
    voucherKind,
    sheetName: voucherKind === 'purchase' ? 'Mua_Hang' : voucherKind === 'sale' ? 'Ban_Hang' : 'Thu_Chi',
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'Ngày hạch toán', fieldKey: 'entryDate' },
      { header: 'Số chứng từ', fieldKey: 'voucherNo' },
      { header: 'Diễn giải', fieldKey: 'description' },
      { header: 'Thành tiền', fieldKey: 'line.amount' },
    ],
  };
}

export function ExportTemplateDrawer({
  open,
  onOpenChange,
  voucherKind,
  canManage,
  legalEntityId,
  from,
  to,
}: ExportTemplateDrawerProps) {
  const t = useTranslations('exportTemplates');
  const locale = useLocale();
  const [draft, setDraft] = useState<DraftTemplate | null>(null);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestPrompt, setSuggestPrompt] = useState('');
  const [suggestMeta, setSuggestMeta] = useState<
    (Pick<ExportTemplateSuggestResult, 'source' | 'aiStatus' | 'unmatchedTokens'> & { count: number }) | null
  >(null);
  const nameId = useId();
  const kindId = useId();
  const sheetId = useId();
  const dateFmtId = useId();
  const suggestPromptId = useId();

  // Draft-generation token (#8114): a suggestion answer may only touch the draft that asked.
  const suggestGuard = useRef(createSuggestGuard()).current;

  useEffect(() => {
    if (!open) suggestGuard.invalidate();
  }, [open, suggestGuard]);

  const resetSuggestState = () => {
    suggestGuard.invalidate();
    setSuggestOpen(false);
    setSuggestPrompt('');
    setSuggestMeta(null);
  };

  const list = useQuery({
    ...orpc.exportTemplates.list.queryOptions({
      input: {
        voucherKind,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: open,
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: orpc.exportTemplates.list.key() });

  const create = useMutation(
    orpc.exportTemplates.create.mutationOptions({
      onSuccess: async () => {
        resetSuggestState();
        setDraft(null);
        await invalidate();
      },
    }),
  );

  const update = useMutation(
    orpc.exportTemplates.update.mutationOptions({
      onSuccess: async () => {
        resetSuggestState();
        setDraft(null);
        await invalidate();
      },
    }),
  );

  const newTemplateButtonRef = useRef<HTMLButtonElement | null>(null);
  const confirmedDeleteRef = useRef(false);

  const remove = useMutation(
    orpc.exportTemplates.delete.mutationOptions({
      onSuccess: invalidate,
    }),
  );

  const suggest = useMutation(orpc.exportTemplates.suggest.mutationOptions());

  const applySuggestion = (data: ExportTemplateSuggestResult) => {
    setSuggestMeta({
      source: data.source,
      aiStatus: data.aiStatus,
      unmatchedTokens: data.unmatchedTokens,
      count: data.columns.length,
    });
    if (data.columns.length > 0) {
      setDraft((prev) =>
        prev
          ? {
              ...prev,
              sheetName: data.sheetName,
              dateFormat: data.dateFormat,
              columns: data.columns.map((col) => ({ ...col })),
            }
          : prev,
      );
    }
  };

  const runSuggest = () => {
    if (!draft || !suggestPrompt.trim()) return;
    const token = suggestGuard.capture();
    suggest.mutate(
      {
        voucherKind: draft.voucherKind,
        prompt: suggestPrompt.trim(),
        language: locale === 'en' ? 'en' : 'vi',
      },
      { onSuccess: (data) => suggestGuard.applyIfCurrent(token, () => applySuggestion(data)) },
    );
  };

  const [lastDownloadKind, setLastDownloadKind] = useState<ExportTemplateVoucherKind>(voucherKind);

  const downloadFile = useMutation({
    mutationFn: async (target: { preset?: ExportTemplatePreset; template?: ExportTemplate }) => {
      const actualKind = target.template?.voucherKind ?? target.preset?.voucherKind ?? voucherKind;
      setLastDownloadKind(actualKind);
      const baseParams = exportQuery(
        { ...(from ? { from } : {}), ...(to ? { to } : {}) },
        legalEntityId,
      );
      const query = new URLSearchParams(baseParams);
      let filename = `${getCurrentOrg() ?? 'org'}-export.xlsx`;
      if (target.template) {
        query.set('templateId', target.template.id);
        filename = `${getCurrentOrg() ?? 'org'}-${target.template.sheetName}.xlsx`;
      } else if (target.preset) {
        query.set('preset', target.preset.id);
        query.set('voucherKind', target.preset.voucherKind);
        filename = `${getCurrentOrg() ?? 'org'}-${target.preset.id}-${target.preset.voucherKind}.xlsx`;
      }
      const response = await apiFetch(`/api/export/custom.xlsx?${query.toString()}`);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  });
  const { reset: resetDownloadFile } = downloadFile;
  useEffect(() => {
    resetDownloadFile();
  }, [legalEntityId, from, to, open, resetDownloadFile]);

  const startClone = (preset: ExportTemplatePreset) => {
    resetSuggestState();
    setDraft({
      id: null,
      name: `${preset.name} (Custom)`,
      voucherKind: preset.voucherKind,
      sheetName: preset.sheetName.slice(0, 31),
      dateFormat: preset.dateFormat,
      columns: preset.columns.map((c) => ({ ...c })),
    });
  };

  const startEdit = (template: ExportTemplate) => {
    resetSuggestState();
    setDraft({
      id: template.id,
      name: template.name,
      voucherKind: template.voucherKind,
      sheetName: template.sheetName,
      dateFormat: template.dateFormat,
      columns: template.columns.map((c) => ({ ...c })),
    });
  };

  const updateColumn = (index: number, patch: Partial<ExportTemplateColumn>) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const next = prev.columns.map((col, i) => (i === index ? { ...col, ...patch } : col));
      return { ...prev, columns: next };
    });
  };

  const moveColumn = (index: number, delta: -1 | 1) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const target = index + delta;
      if (target < 0 || target >= prev.columns.length) return prev;
      const next = [...prev.columns];
      const item = next[index];
      const swap = next[target];
      if (!item || !swap) return prev;
      next[index] = swap;
      next[target] = item;
      return { ...prev, columns: next };
    });
  };

  const removeColumn = (index: number) => {
    setDraft((prev) => {
      if (!prev || prev.columns.length <= 1) return prev;
      return { ...prev, columns: prev.columns.filter((_, i) => i !== index) };
    });
  };

  const addColumn = () => {
    setDraft((prev) => {
      if (!prev || prev.columns.length >= EXPORT_TEMPLATE_MAX_COLUMNS) return prev;
      return {
        ...prev,
        columns: [...prev.columns, { header: '', fieldKey: 'description' }],
      };
    });
  };

  const submitDraft = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft) return;
    const cleanedColumns = draft.columns.map((col) => ({
      header: col.header.trim(),
      fieldKey: col.fieldKey,
      ...(col.fieldKey === 'static' && col.staticValue !== undefined ? { staticValue: col.staticValue } : {}),
    }));
    if (draft.id) {
      update.mutate({
        id: draft.id,
        name: draft.name.trim(),
        voucherKind: draft.voucherKind,
        sheetName: draft.sheetName.trim(),
        dateFormat: draft.dateFormat,
        columns: cleanedColumns,
      });
    } else {
      create.mutate({
        legalEntityId: legalEntityId ?? null,
        name: draft.name.trim(),
        voucherKind: draft.voucherKind,
        sheetName: draft.sheetName.trim(),
        dateFormat: draft.dateFormat,
        columns: cleanedColumns,
      });
    }
  };

  const saving = create.isPending || update.isPending;
  const saveError = create.error ?? update.error;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent closeLabel={t('close')} className="sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('subtitle')}</SheetDescription>
        </SheetHeader>
        <SheetBody className="space-y-6">
          {downloadFile.error && (
            isEinvoiceLifecycleExportBlockedError(downloadFile.error) ? (
              <ExportLifecycleGuardBanner
                slug={getCurrentOrg() ?? ''}
                error={downloadFile.error}
                direction={lastDownloadKind === 'sale' ? 'sale' : 'purchase'}
                legalEntityId={legalEntityId}
                from={from}
                to={to}
                useRange
              />
            ) : (
              <ErrorText>{errorMessage(downloadFile.error)}</ErrorText>
            )
          )}
          {list.isLoading ? (
            <RowsSkeleton />
          ) : list.error ? (
            <ErrorText>{errorMessage(list.error)}</ErrorText>
          ) : draft ? (
            <form className="space-y-4" onSubmit={submitDraft} noValidate>
              <div className="rounded-md border p-3">
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11 w-full justify-between px-2 text-left text-sm font-medium"
                  aria-expanded={suggestOpen}
                  onClick={() => setSuggestOpen((prev) => !prev)}
                >
                  <span>{t('suggestToggle')}</span>
                  <span aria-hidden="true" className="text-xs text-muted-foreground">
                    {suggestOpen ? '-' : '+'}
                  </span>
                </Button>
                {suggestOpen && (
                  <div className="mt-3 space-y-3 border-t pt-3">
                    <p className="text-xs text-muted-foreground">{t('suggestHint')}</p>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor={suggestPromptId} className="text-xs font-normal text-muted-foreground">
                        {t('suggestPromptLabel')}
                      </Label>
                      <Textarea
                        id={suggestPromptId}
                        rows={3}
                        maxLength={4000}
                        placeholder={t('suggestPlaceholder')}
                        value={suggestPrompt}
                        onChange={(e) => setSuggestPrompt(e.target.value)}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="min-h-11"
                        loading={suggest.isPending}
                        disabled={suggest.isPending || !suggestPrompt.trim()}
                        onClick={runSuggest}
                      >
                        {t('suggestAction')}
                      </Button>
                      {suggestMeta && (
                        <Badge variant={suggestMeta.source === 'ai' ? 'secondary' : 'outline'}>
                          {suggestMeta.source === 'ai' ? t('suggestSourceAi') : t('suggestSourceDeterministic')}
                        </Badge>
                      )}
                    </div>
                    {suggest.error && <ErrorText>{errorMessage(suggest.error)}</ErrorText>}
                    {suggestMeta && (
                      <div className="space-y-1 text-xs text-muted-foreground">
                        <p>
                          {suggestMeta.count > 0
                            ? t('suggestApplied', { count: String(suggestMeta.count) })
                            : t('suggestNoMatch')}
                        </p>
                        {suggestMeta.aiStatus === 'budget_exceeded' && <p>{t('suggestBudgetExceeded')}</p>}
                        {suggestMeta.unmatchedTokens.length > 0 && (
                          <p>{t('suggestUnmatched', { tokens: suggestMeta.unmatchedTokens.join(', ') })}</p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <Label htmlFor={nameId} className="text-xs font-normal text-muted-foreground">
                    {t('nameLabel')}
                  </Label>
                  <Input
                    id={nameId}
                    className="min-h-11"
                    maxLength={120}
                    value={draft.name}
                    onChange={(e) => setDraft((prev) => (prev ? { ...prev, name: e.target.value } : prev))}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor={kindId} className="text-xs font-normal text-muted-foreground">
                    {t('voucherKindLabel')}
                  </Label>
                  <NativeSelect
                    id={kindId}
                    className="min-h-11"
                    value={draft.voucherKind}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev ? { ...prev, voucherKind: e.target.value as ExportTemplateVoucherKind } : prev,
                      )
                    }
                  >
                    {EXPORT_TEMPLATE_VOUCHER_KINDS.map((kind) => (
                      <NativeSelectOption key={kind} value={kind}>
                        {t(`voucherKinds.${kind}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor={sheetId} className="text-xs font-normal text-muted-foreground">
                    {t('sheetNameLabel')}
                  </Label>
                  <Input
                    id={sheetId}
                    className="min-h-11"
                    maxLength={31}
                    value={draft.sheetName}
                    onChange={(e) => setDraft((prev) => (prev ? { ...prev, sheetName: e.target.value } : prev))}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor={dateFmtId} className="text-xs font-normal text-muted-foreground">
                    {t('dateFormatLabel')}
                  </Label>
                  <NativeSelect
                    id={dateFmtId}
                    className="min-h-11"
                    value={draft.dateFormat}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev ? { ...prev, dateFormat: e.target.value as ExportTemplateDateFormat } : prev,
                      )
                    }
                  >
                    {EXPORT_TEMPLATE_DATE_FORMATS.map((fmt) => (
                      <NativeSelectOption key={fmt} value={fmt}>
                        {fmt}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t('columnsHeading', { count: String(draft.columns.length) })}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={draft.columns.length >= EXPORT_TEMPLATE_MAX_COLUMNS}
                    onClick={addColumn}
                  >
                    {t('addColumn')}
                  </Button>
                </div>
                <ul className="space-y-2">
                  {draft.columns.map((col, index) => (
                    <li key={index} className="flex flex-wrap items-center gap-2 rounded-md border p-2">
                      <Input
                        aria-label={t('columnHeaderPlaceholder')}
                        placeholder={t('columnHeaderPlaceholder')}
                        className="min-w-36 flex-1"
                        maxLength={120}
                        value={col.header}
                        onChange={(e) => updateColumn(index, { header: e.target.value })}
                      />
                      <NativeSelect
                        aria-label={t('columnsHeading', { count: String(draft.columns.length) })}
                        className="min-w-44"
                        value={col.fieldKey}
                        onChange={(e) =>
                          updateColumn(index, { fieldKey: e.target.value as CanonicalVoucherFieldKey })
                        }
                      >
                        {CANONICAL_VOUCHER_FIELD_KEYS.map((key) => (
                          <NativeSelectOption key={key} value={key}>
                            {t(`fields.${FIELD_LABEL_KEY[key]}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      {col.fieldKey === 'static' && (
                        <Input
                          aria-label={t('staticValuePlaceholder')}
                          placeholder={t('staticValuePlaceholder')}
                          className="min-w-28"
                          maxLength={120}
                          value={col.staticValue ?? ''}
                          onChange={(e) => updateColumn(index, { staticValue: e.target.value })}
                        />
                      )}
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={index === 0}
                          onClick={() => moveColumn(index, -1)}
                        >
                          {t('moveUp')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={index === draft.columns.length - 1}
                          onClick={() => moveColumn(index, 1)}
                        >
                          {t('moveDown')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={draft.columns.length <= 1}
                          onClick={() => removeColumn(index)}
                        >
                          {t('removeColumn')}
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>

              {saveError && <ErrorText>{errorMessage(saveError)}</ErrorText>}

              <div className="flex flex-wrap gap-2">
                <Button
                  type="submit"
                  loading={saving}
                  disabled={saving || !draft.name.trim() || !draft.sheetName.trim() || draft.columns.some((c) => !c.header.trim())}
                >
                  {t('saveTemplate')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    resetSuggestState();
                    setDraft(null);
                  }}
                >
                  {t('cancelEdit')}
                </Button>
              </div>
            </form>
          ) : (
            <>
              <section className="space-y-2">
                <p className="text-xs font-medium text-muted-foreground">{t('presetsHeading')}</p>
                <ul className="divide-y rounded-md border">
                  {(list.data?.presets ?? []).map((preset) => (
                    <li
                      key={`${preset.id}:${preset.voucherKind}`}
                      className="flex flex-wrap items-center justify-between gap-2 p-3"
                      data-testid={`export-preset-${preset.id}-${preset.voucherKind}`}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{preset.name}</span>
                        <Badge variant="outline">{t(`voucherKinds.${preset.voucherKind}`)}</Badge>
                        <span className="text-xs text-muted-foreground">{preset.dateFormat}</span>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                          loading={
                            downloadFile.isPending &&
                            downloadFile.variables?.preset?.id === preset.id &&
                            downloadFile.variables?.preset?.voucherKind === preset.voucherKind
                          }
                          disabled={downloadFile.isPending}
                          onClick={() => downloadFile.mutate({ preset })}
                        >
                          {t('exportNow')}
                        </Button>
                        {canManage && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={() => startClone(preset)}
                          >
                            {t('clonePreset')}
                          </Button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>

              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground">{t('customHeading')}</p>
                  {canManage && (
                    <Button
                      ref={newTemplateButtonRef}
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        resetSuggestState();
                        setDraft(emptyDraft(voucherKind));
                      }}
                    >
                      {t('newTemplate')}
                    </Button>
                  )}
                </div>
                {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
                {(list.data?.templates ?? []).length === 0 ? (
                  <p className="text-sm text-subtle-foreground">
                    {canManage ? t('emptyCustom') : t('emptyCustomReadOnly')}
                  </p>
                ) : (
                  <ul className="divide-y rounded-md border">
                    {(list.data?.templates ?? []).map((template) => (
                      <li key={template.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{template.name}</span>
                          <Badge variant="secondary">{t(`voucherKinds.${template.voucherKind}`)}</Badge>
                          <span className="text-xs text-muted-foreground">{template.dateFormat}</span>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            loading={downloadFile.isPending}
                            onClick={() => downloadFile.mutate({ template })}
                          >
                            {t('exportNow')}
                          </Button>
                          {canManage && (
                            <>
                              <Button type="button" size="sm" variant="ghost" onClick={() => startEdit(template)}>
                                {t('editTemplate')}
                              </Button>
                              <ConfirmDialog
                                destructive
                                disabled={remove.isPending}
                                onOpenChange={(nextOpen) => {
                                  if (nextOpen) confirmedDeleteRef.current = false;
                                }}
                                finalFocus={() => (confirmedDeleteRef.current ? (newTemplateButtonRef.current ?? true) : true)}
                                title={t('deleteConfirmTitle')}
                                description={t('deleteConfirmDesc', { name: template.name })}
                                confirm={t('deleteConfirmBtn')}
                                render={
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="max-md:min-h-11 pointer-coarse:min-h-11"
                                    loading={remove.isPending && remove.variables?.id === template.id}
                                    aria-label={t('deleteTemplateOf', { name: template.name })}
                                  />
                                }
                                onConfirm={() => {
                                  if (!remove.isPending) {
                                    confirmedDeleteRef.current = true;
                                    remove.mutate({ id: template.id });
                                  }
                                }}
                              >
                                {t('deleteTemplate')}
                              </ConfirmDialog>
                            </>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
