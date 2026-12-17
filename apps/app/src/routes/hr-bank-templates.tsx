// SPDX-License-Identifier: AGPL-3.0-only
// "Mẫu file lương", the saved layouts of the banks' bulk-salary files in the HR app (#2893, payroll plan 6.4 and 10 row 4, ADR-0046): an owner or admin sets a bank's columns, their order, their
// headers and the payment's content text once; the export applies the template they pick. A template holds no person's data. Ludy writes a file and never initiates a payment. Owners and admins only:
// the server, the database's policies and the menu all say so. No AI in this screen; it works the same with AI off.
import { useMutation, useQuery, type QueryKey } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_BANK_CONTENT_MAX,
  HR_BANK_HEADER_MAX,
  HR_BANK_NAME_MAX,
  HR_VN_BANK_PRESET_CODES,
  type HrBankTemplate,
  type HrVnBankPresetCode,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import {
  handleOptimisticQueueError,
  isSameOrgContext,
  prepareOptimisticQueueMutation,
  useMountedRef,
} from '../components/hr/hr-optimistic-queue.ts';
import { HrDataTableSkeleton } from '../components/hr/hr-skeletons.tsx';
import { DataTable, Empty, ErrorText, PageCanvas, PageHeader } from '../components/ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { blankTemplateForm, formOfTemplate, moveColumn, presetTemplateForm, templateInput, templateProblems, type TemplateForm } from '../lib/bank-template.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.bankTemplates.key() });

function TemplateEditor({
  template,
  initialPreset,
  listQueryKey,
  onClose,
}: {
  template: HrBankTemplate | null;
  initialPreset?: HrVnBankPresetCode | undefined;
  listQueryKey: QueryKey;
  onClose: () => void;
}) {
  const t = useTranslations('hrBankTemplates');
  const mountedRef = useMountedRef();
  const [form, setForm] = useState<TemplateForm>(() =>
    template ? formOfTemplate(template) : initialPreset ? presetTemplateForm(initialPreset) : blankTemplateForm(),
  );
  const problems = templateProblems(form);
  const save = useMutation({
    mutationFn: () => {
      const input = templateInput(form);
      return template ? client.hr.payroll.bankTemplates.edit({ templateId: template.id, ...input }) : client.hr.payroll.bankTemplates.create(input);
    },
    onMutate: async () => {
      const input = templateInput(form);
      if (template) {
        return prepareOptimisticQueueMutation<HrBankTemplate>({
          itemId: template.id,
          cancelPrefixKey: orpc.hr.payroll.bankTemplates.list.key(),
          queryKey: listQueryKey,
          statusFilter: '',
          nextStatus: '',
          previousNote: undefined,
          updateRow: (row) => ({ ...row, name: input.name, layout: input.layout }),
        });
      }
      const startedOrg = getCurrentOrg();
      if (typeof queryClient?.cancelQueries === 'function') {
        await queryClient.cancelQueries({ queryKey: orpc.hr.payroll.bankTemplates.list.key() });
      }
      if (getCurrentOrg() !== startedOrg) {
        return {
          startedOrg,
          queryKey: listQueryKey,
          previousRows: undefined as readonly HrBankTemplate[] | undefined,
          itemId: '',
          previousNote: undefined,
        };
      }
      const previousRows = queryClient?.getQueryData?.<readonly HrBankTemplate[]>(listQueryKey);
      const optimisticId = `optimistic-${Date.now()}`;
      if (previousRows !== undefined && typeof queryClient?.setQueryData === 'function') {
        const optimisticRow: HrBankTemplate = {
          id: optimisticId,
          legalEntityId: previousRows[0]?.legalEntityId ?? '',
          name: input.name,
          layout: input.layout,
          updatedAt: new Date().toISOString(),
        };
        queryClient.setQueryData(listQueryKey, [...previousRows, optimisticRow]);
      }
      return {
        startedOrg,
        queryKey: listQueryKey,
        previousRows,
        itemId: optimisticId,
        previousNote: undefined,
      };
    },
    onError: (err, _vars, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        formatRollbackToast: (message) => t('toast.rollbackFailed', { message }),
      }),
    onSuccess: (res, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      if (!template && context?.itemId && typeof queryClient?.getQueryData === 'function' && typeof queryClient?.setQueryData === 'function') {
        const cur = queryClient.getQueryData<readonly HrBankTemplate[]>(context.queryKey);
        if (cur) {
          queryClient.setQueryData(
            context.queryKey,
            cur.map((row) => (row.id === context.itemId ? { ...row, id: res.templateId } : row)),
          );
        }
      }
      toast(template ? t('toast.updated') : t('toast.created'));
      if (mountedRef.current) onClose();
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refresh();
    },
  });
  const setHeader = (index: number, header: string) => setForm((s) => ({ ...s, columns: s.columns.map((c, i) => (i === index ? { ...c, header } : c)) }));
  return (
    <Card className="mb-6 block p-4" aria-label={t('formTitle')} data-testid="hr-bank-template-form">
      <h2 className="text-base font-medium text-foreground">{template ? t('editTitle') : t('newTitle')}</h2>
      <div className="mt-3 space-y-2 rounded-lg bg-muted/30 p-3">
        <p className="text-xs font-medium text-foreground">{t('presetsTitle')}</p>
        <p className="text-xs text-muted-foreground">{t('presetsHint')}</p>
        <div className="flex flex-wrap gap-2" data-testid="hr-bank-template-form-presets">
          {HR_VN_BANK_PRESET_CODES.map((code) => (
            <Button
              key={code}
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              onClick={() => setForm(presetTemplateForm(code))}
              data-testid={`hr-bank-template-preset-${code}`}
            >
              {t('presetButton', { code })}
            </Button>
          ))}
        </div>
      </div>
      <div className="mt-3 space-y-1">
        <Label htmlFor="hr-bank-name">{t('name')}</Label>
        <Input id="hr-bank-name" value={form.name} maxLength={HR_BANK_NAME_MAX} aria-invalid={problems.has('name')} onChange={(e) => setForm((s) => ({ ...s, name: e.target.value }))} data-testid="hr-bank-name" />
      </div>
      <fieldset className="mt-4 space-y-2">
        <legend className="text-sm font-medium text-foreground">{t('columns')}</legend>
        <p className="text-xs text-muted-foreground">{t('columnsHint')}</p>
        {form.columns.map((c, index) => (
          <div key={c.key} className="grid items-end gap-2 sm:grid-cols-[10rem_1fr_auto]" data-testid="hr-bank-column">
            <span className="text-sm text-foreground">{t(`columnNames.${c.key}`)}</span>
            <div className="space-y-1">
              <Label htmlFor={`hr-bank-header-${c.key}`} className="sr-only">
                {t('header', { column: t(`columnNames.${c.key}`) })}
              </Label>
              <Input id={`hr-bank-header-${c.key}`} value={c.header} maxLength={HR_BANK_HEADER_MAX} aria-invalid={problems.has(`header:${c.key}`)} onChange={(e) => setHeader(index, e.target.value)} />
            </div>
            <div className="flex gap-1">
              <Button type="button" variant="outline" size="sm" className={`${PHONE_TARGET} max-md:min-w-11`} disabled={index === 0} aria-label={t('up', { column: t(`columnNames.${c.key}`) })} onClick={() => setForm((s) => ({ ...s, columns: moveColumn(s.columns, index, -1) }))}>
                {t('upShort')}
              </Button>
              <Button type="button" variant="outline" size="sm" className={`${PHONE_TARGET} max-md:min-w-11`} disabled={index === form.columns.length - 1} aria-label={t('down', { column: t(`columnNames.${c.key}`) })} onClick={() => setForm((s) => ({ ...s, columns: moveColumn(s.columns, index, 1) }))}>
                {t('downShort')}
              </Button>
            </div>
          </div>
        ))}
      </fieldset>
      <div className="mt-4 space-y-1">
        <Label htmlFor="hr-bank-content">{t('content')}</Label>
        <Input id="hr-bank-content" value={form.content} maxLength={HR_BANK_CONTENT_MAX} aria-invalid={problems.has('content')} onChange={(e) => setForm((s) => ({ ...s, content: e.target.value }))} data-testid="hr-bank-content" />
        <p className="text-xs text-muted-foreground">{t('contentHint', { token: '{month}' })}</p>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button className={`${PHONE_TARGET} max-md:min-w-11`} loading={save.isPending} disabled={problems.size > 0 || save.isPending} onClick={() => save.mutate()} data-testid="hr-bank-save">
          {t('save')}
        </Button>
        <Button variant="ghost" className={`${PHONE_TARGET} max-md:min-w-11`} onClick={onClose}>
          {t('cancel')}
        </Button>
        {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      </div>
    </Card>
  );
}

export function HrBankTemplatesContent() {
  const t = useTranslations('hrBankTemplates');
  const mountedRef = useMountedRef();
  const listQueryOptions = orpc.hr.payroll.bankTemplates.list.queryOptions({ input: {} });
  const list = useQuery(listQueryOptions);
  // A template being edited, or a new one: the editor is keyed so each opens fresh.
  const [editing, setEditing] = useState<{ template: HrBankTemplate | null; preset?: HrVnBankPresetCode | undefined } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (templateId: string) => client.hr.payroll.bankTemplates.delete({ templateId }),
    onMutate: (templateId: string) =>
      prepareOptimisticQueueMutation<HrBankTemplate>({
        itemId: templateId,
        cancelPrefixKey: orpc.hr.payroll.bankTemplates.list.key(),
        queryKey: listQueryOptions.queryKey,
        statusFilter: 'active',
        nextStatus: 'deleted',
        previousNote: undefined,
        clearNote: () => setConfirming(null),
        updateRow: (row) => row,
      }),
    onSuccess: (_done, templateId, context) => {
      if (!isSameOrgContext(context)) return;
      if (mountedRef.current) {
        setConfirming(null);
        // A template deleted while its editor is open: the editor goes with it, so it cannot be saved into a 404.
        setEditing((open) => (open?.template?.id === templateId ? null : open));
      }
      toast(t('toast.deleted'));
    },
    onError: (err, _templateId, context) => {
      if (isSameOrgContext(context) && mountedRef.current) {
        setConfirming(null);
      }
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        formatRollbackToast: (message) => t('toast.rollbackFailed', { message }),
      });
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refresh();
    },
  });
  const rows = list.data ?? [];
  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={t('subtitleInfo')}
        actions={
          <Button className={PHONE_TARGET} disabled={editing !== null} onClick={() => setEditing({ template: null })} data-testid="hr-bank-new">
            {t('new')}
          </Button>
        }
      />
      {editing === null && (
        <Card className="mb-6 block p-4" data-testid="hr-bank-presets-bar">
          <div className="space-y-1">
            <h2 className="text-sm font-medium text-foreground">{t('presetsTitle')}</h2>
            <p className="text-xs text-muted-foreground">{t('presetsHint')}</p>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {HR_VN_BANK_PRESET_CODES.map((code) => (
              <Button
                key={code}
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => setEditing({ template: null, preset: code })}
                data-testid={`hr-bank-preset-new-${code}`}
              >
                {t('presetButton', { code })}
              </Button>
            ))}
          </div>
        </Card>
      )}
      {editing && (
        <TemplateEditor
          key={editing.template?.id ?? (editing.preset ? `new-${editing.preset}` : 'new')}
          template={editing.template}
          initialPreset={editing.preset}
          listQueryKey={listQueryOptions.queryKey}
          onClose={() => setEditing(null)}
        />
      )}
      {list.isPending ? (
        <HrDataTableSkeleton columns={4} rows={3} testId="hr-bank-templates-skeleton" />
      ) : list.error ? (
        <ErrorText>{errorMessage(list.error)}</ErrorText>
      ) : rows.length === 0 ? (
        <Empty title={t('empty')} hint={t('emptyHint')} />
      ) : (
        <DataTable stacked scrollFade head={[t('name'), t('order'), t('content'), '']}>
          {rows.map((r) => (
            <TableRow key={r.id} data-testid="hr-bank-row">
              <TableCell data-label={t('name')} className="font-medium text-foreground">
                {r.name}
              </TableCell>
              <TableCell data-label={t('order')} className="text-sm text-muted-foreground">
                {r.layout.columns.map((c) => c.header).join(' / ')}
              </TableCell>
              <TableCell data-label={t('content')} className="text-sm text-muted-foreground">
                {r.layout.content}
              </TableCell>
              <TableCell className="text-right">
                {confirming === r.id ? (
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span className="text-xs text-foreground">{t('deleteConfirm', { name: r.name })}</span>
                    <Button variant="destructive" size="sm" className={`${PHONE_TARGET} max-md:min-w-11`} loading={remove.isPending && remove.variables === r.id} onClick={() => remove.mutate(r.id)} data-testid="hr-bank-delete-confirm">
                      {t('delete')}
                    </Button>
                    <Button variant="ghost" size="sm" className={`${PHONE_TARGET} max-md:min-w-11`} onClick={() => setConfirming(null)}>
                      {t('cancel')}
                    </Button>
                  </span>
                ) : (
                  <div className="inline-flex flex-wrap items-center justify-end gap-1">
                    <Button variant="ghost" size="sm" className={`${PHONE_TARGET} max-md:min-w-11`} disabled={editing !== null} onClick={() => setEditing({ template: r })} data-testid="hr-bank-edit">
                      {t('edit')}
                    </Button>
                    <Button variant="ghost" size="sm" className={`${PHONE_TARGET} max-md:min-w-11`} onClick={() => setConfirming(r.id)} data-testid="hr-bank-delete">
                      {t('delete')}
                    </Button>
                  </div>
                )}
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}
      {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
    </PageCanvas>
  );
}

export function HrBankTemplatesPage() {
  const { slug = '' } = (useParams({ strict: false }) as { slug?: string } | undefined) ?? {};
  return <HrBankTemplatesContent key={slug} />;
}
