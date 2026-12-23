// SPDX-License-Identifier: AGPL-3.0-only
// Reusable CRM Custom Fields display, inline editor, and Dy tainted Suggest card for Contact, Company, and Deal
// detail screens (#12122, Wave D2). Hides cleanly when the org has 0 active custom fields for the entity type,
// works 100% deterministically with AI off, uses <ProposalSurface proposed> + <CoworkerAttribution coworker="sales">,
// never includes a coworker chat drawer or "Hỏi Dy" button, and never silently overwrites human-verified values.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CRM_CUSTOM_FIELD_TEXT_MAX,
  isCalendarDate,
  parseCustomFieldManualInput,
  type CrmCustomFieldDefinition,
  type CrmCustomFieldEntityType,
  type CrmCustomFieldScalarValue,
  type CrmCustomFieldSuggestItem,
  type CrmCustomFieldSuggestOutput,
  type CrmCustomFieldValueRecord,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { isCrmAiEnabled } from './crm-hygiene-badge.tsx';
import { DateInput } from './date-input.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function displayValueOf(
  def: CrmCustomFieldDefinition,
  value: CrmCustomFieldScalarValue,
  fmt: { date: (iso: string) => string; yes: string; no: string; empty: string },
): string {
  if (value === null || value === '') return fmt.empty;
  if (def.fieldType === 'boolean') return value === true ? fmt.yes : fmt.no;
  if (def.fieldType === 'date' && typeof value === 'string') return fmt.date(value);
  if (def.fieldType === 'select' && typeof value === 'string') {
    return (def.options ?? []).find((o) => o.key === value)?.label ?? value;
  }
  return String(value);
}

function draftStringOf(def: CrmCustomFieldDefinition, rec: CrmCustomFieldValueRecord | undefined): string {
  if (!rec || rec.value === null) return '';
  if (def.fieldType === 'boolean') return rec.value === true ? 'true' : 'false';
  return String(rec.value);
}

export function CrmCustomFieldsSection({
  entityType,
  entityId,
  canEdit,
}: {
  entityType: CrmCustomFieldEntityType;
  entityId: string;
  canEdit: boolean;
}) {
  const t = useTranslations('crmCustomFields');
  const format = useFormat();
  const aiEnabled = isCrmAiEnabled();

  const [editing, setEditing] = useState(false);
  const [initialDrafts, setInitialDrafts] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [suggestResult, setSuggestResult] = useState<CrmCustomFieldSuggestOutput | null>(null);
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [applyingFieldId, setApplyingFieldId] = useState<string | 'all' | null>(null);

  const valuesQuery = useQuery({
    ...orpc.crm.crmCustomFields.valuesGet.queryOptions({
      input: { entityType, entityId },
    }),
    retry: false,
  });

  const definitions = useMemo(
    () => (Array.isArray(valuesQuery.data?.definitions) ? valuesQuery.data.definitions : []),
    [valuesQuery.data],
  );
  const valueByFieldId = useMemo(
    () => new Map((Array.isArray(valuesQuery.data?.values) ? valuesQuery.data.values : []).map((v) => [v.fieldId, v])),
    [valuesQuery.data],
  );
  const definitionById = useMemo(
    () => new Map(definitions.map((d) => [d.id, d])),
    [definitions],
  );

  const eligibleForSuggest = useMemo(
    () =>
      definitions.some((def) => {
        const existing = valueByFieldId.get(def.id);
        return !existing || existing.humanVerifiedAt === null;
      }),
    [definitions, valueByFieldId],
  );
  const skippedVerifiedCount = useMemo(
    () =>
      definitions.filter((def) => {
        const existing = valueByFieldId.get(def.id);
        return existing !== undefined && existing.humanVerifiedAt !== null;
      }).length,
    [definitions, valueByFieldId],
  );

  const visibleSuggestions = useMemo(() => {
    if (!suggestResult) return [];
    return suggestResult.suggestions.filter((s) => {
      if (dismissedIds.has(s.fieldId)) return false;
      const existing = valueByFieldId.get(s.fieldId);
      if (existing && existing.humanVerifiedAt !== null) return false;
      return definitionById.has(s.fieldId);
    });
  }, [suggestResult, dismissedIds, valueByFieldId, definitionById]);

  const setValuesMutation = useMutation(
    orpc.crm.crmCustomFields.setValues.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: orpc.crm.crmCustomFields.valuesGet.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.crmCustomFields.valuesBatch.key() });
        if (entityType === 'deal') {
          void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.list.key() });
          void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.board.key() });
        } else {
          void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.key() });
        }
      },
    }),
  );

  const suggestMutation = useMutation({
    mutationFn: () => client.crm.crmCustomFields.suggest({ entityType, entityId }),
    onSuccess: (data) => {
      setSuggestResult(data);
      setDismissedIds(new Set());
      setNotice(null);
    },
  });

  if (valuesQuery.error) {
    return (
      <Card className="space-y-2 p-4" data-testid={`crm-custom-fields-error-${entityType}`}>
        <h3 className="text-sm font-medium text-foreground">{t('detail.title')}</h3>
        <ErrorText>{errorMessage(valuesQuery.error)}</ErrorText>
        <div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => void valuesQuery.refetch()}
            data-testid={`crm-custom-fields-retry-${entityType}`}
          >
            {t('detail.retry')}
          </Button>
        </div>
      </Card>
    );
  }

  if (valuesQuery.isPending || definitions.length === 0) {
    return null;
  }

  const startEdit = () => {
    const initial: Record<string, string> = {};
    for (const def of definitions) {
      initial[def.id] = draftStringOf(def, valueByFieldId.get(def.id));
    }
    setInitialDrafts(initial);
    setDrafts(initial);
    setFieldErrors({});
    setNotice(null);
    setValuesMutation.reset();
    setEditing(true);
  };

  const handleSaveManual = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const nextErrors: Record<string, string> = {};
    const payload: { fieldId: string; value: CrmCustomFieldScalarValue }[] = [];

    for (const def of definitions) {
      const raw = (drafts[def.id] ?? '').trim();
      const orig = (initialDrafts[def.id] ?? '').trim();
      if (raw === orig) continue;
      if (raw === '') {
        payload.push({ fieldId: def.id, value: null });
        continue;
      }
      if (def.fieldType === 'number') {
        const parsed = parseCustomFieldManualInput(def, raw);
        if (!parsed.ok) {
          nextErrors[def.id] = t('detail.invalidNumber');
          continue;
        }
        payload.push({ fieldId: def.id, value: parsed.value });
      } else if (def.fieldType === 'decimal') {
        const parsed = parseCustomFieldManualInput(def, raw);
        if (!parsed.ok) {
          nextErrors[def.id] = t('detail.invalidDecimal');
          continue;
        }
        payload.push({ fieldId: def.id, value: parsed.value });
      } else if (def.fieldType === 'date') {
        if (!isCalendarDate(raw)) {
          nextErrors[def.id] = t('detail.invalidDate');
          continue;
        }
        payload.push({ fieldId: def.id, value: raw });
      } else if (def.fieldType === 'boolean') {
        payload.push({ fieldId: def.id, value: raw === 'true' });
      } else {
        payload.push({ fieldId: def.id, value: raw });
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      return;
    }

    if (payload.length === 0) {
      setFieldErrors({});
      setEditing(false);
      return;
    }

    setFieldErrors({});
    setValuesMutation.mutate(
      {
        entityType,
        entityId,
        source: 'human',
        values: payload,
      },
      {
        onSuccess: () => {
          setEditing(false);
          setNotice(t('detail.savedNotice'));
        },
      },
    );
  };

  const applySuggestions = (items: readonly CrmCustomFieldSuggestItem[], mode: string | 'all') => {
    if (items.length === 0) return;
    setApplyingFieldId(mode);
    setNotice(null);
    setValuesMutation.mutate(
      {
        entityType,
        entityId,
        source: 'ai_accepted',
        values: items.map((item) => ({
          fieldId: item.fieldId,
          value: item.proposedValue,
        })),
      },
      {
        onSuccess: () => {
          setDismissedIds((prev) => {
            const next = new Set(prev);
            for (const item of items) next.add(item.fieldId);
            return next;
          });
          setNotice(t('detail.suggestApplied', { count: String(items.length) }));
        },
        onSettled: () => setApplyingFieldId(null),
      },
    );
  };

  const fmtOpts = {
    date: (iso: string) => format.date(iso),
    yes: t('detail.yes'),
    no: t('detail.no'),
    empty: t('detail.emptyValue'),
  };

  return (
    <Card className="space-y-3 p-4" data-testid="crm-custom-fields-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">{t('detail.title')}</h2>
        {canEdit && !editing && (
          <div className="flex flex-wrap items-center gap-1.5">
            {aiEnabled && eligibleForSuggest && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={suggestMutation.isPending}
                onClick={() => suggestMutation.mutate()}
                data-testid="crm-cf-suggest-button"
              >
                {t('detail.suggestButton')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={startEdit}
              data-testid="crm-cf-edit-button"
            >
              {t('detail.edit')}
            </Button>
          </div>
        )}
      </div>

      {notice && (
        <p role="status" className="text-xs text-muted-foreground" data-testid="crm-cf-notice">
          {notice}
        </p>
      )}
      {suggestMutation.error && <ErrorText>{errorMessage(suggestMutation.error)}</ErrorText>}
      {setValuesMutation.error && <ErrorText>{errorMessage(setValuesMutation.error)}</ErrorText>}

      {suggestResult && !editing && (
        <ProposalSurface
          proposed={visibleSuggestions.length > 0}
          className="space-y-3 p-3"
          data-testid="crm-cf-suggest-card"
        >
          <CoworkerAttribution
            coworker="sales"
            badgeLabel={t('detail.suggestBadge')}
            tag={suggestResult.fallbackReason ? 'rule' : 'ai'}
          />

          {visibleSuggestions.length > 0 ? (
            <>
              <p className="text-xs text-muted-foreground">
                {t('detail.suggestSummary', { count: String(visibleSuggestions.length) })}
              </p>
              <ul className="space-y-2">
                {visibleSuggestions.map((item) => {
                  const def = definitionById.get(item.fieldId);
                  if (!def) return null;
                  const formattedCurrent =
                    item.currentValue !== null ? displayValueOf(def, item.currentValue, fmtOpts) : null;
                  const formattedVal = displayValueOf(def, item.proposedValue, fmtOpts);
                  return (
                    <li
                      key={item.fieldId}
                      className="space-y-1.5 rounded-lg border border-border/70 bg-card p-2.5"
                      data-testid={`crm-cf-suggestion-${def.key}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="text-xs font-medium text-muted-foreground">{def.name}: </span>
                          {formattedCurrent !== null ? (
                            <>
                              <span className="text-sm text-muted-foreground line-through">{formattedCurrent}</span>
                              <span className="mx-1 text-xs text-muted-foreground" aria-hidden="true">
                                →
                              </span>
                            </>
                          ) : null}
                          <span className="text-sm font-semibold text-foreground">{formattedVal}</span>
                        </div>
                        <div className="flex items-center gap-1">
                          <Badge variant="outline">
                            {t(`detail.suggestSource.${item.sourceKind}`)}
                          </Badge>
                          <Badge variant="secondary">
                            {t(`detail.suggestConfidence.${item.confidence}`)}
                          </Badge>
                        </div>
                      </div>
                      <p className="text-xs text-muted-foreground" data-testid={`crm-cf-citation-${def.key}`}>
                        <span className="font-medium">{t('detail.suggestCitationLabel')}: </span>
                        &ldquo;{item.citation}&rdquo;
                      </p>
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <Button
                          type="button"
                          size="sm"
                          className={PHONE_TARGET}
                          loading={applyingFieldId === item.fieldId}
                          disabled={applyingFieldId !== null}
                          onClick={() => applySuggestions([item], item.fieldId)}
                          data-testid={`crm-cf-apply-${def.key}`}
                        >
                          {t('detail.applyOne')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          disabled={applyingFieldId !== null}
                          onClick={() =>
                            setDismissedIds((prev) => {
                              const next = new Set(prev);
                              next.add(item.fieldId);
                              return next;
                            })
                          }
                          data-testid={`crm-cf-dismiss-${def.key}`}
                        >
                          {t('detail.dismissOne')}
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                {visibleSuggestions.length > 1 && (
                  <Button
                    type="button"
                    size="sm"
                    className={PHONE_TARGET}
                    loading={applyingFieldId === 'all'}
                    disabled={applyingFieldId !== null}
                    onClick={() => applySuggestions(visibleSuggestions, 'all')}
                    data-testid="crm-cf-apply-all"
                  >
                    {t('detail.applyAll')}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  disabled={applyingFieldId !== null}
                  onClick={() => setSuggestResult(null)}
                >
                  {t('detail.dismissAll')}
                </Button>
              </div>
            </>
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground" data-testid="crm-cf-suggest-empty">
                {suggestResult.fallbackReason
                  ? t(`detail.suggestFallback.${suggestResult.fallbackReason}`)
                  : t('detail.suggestNoResult')}
              </p>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                onClick={() => setSuggestResult(null)}
              >
                {t('detail.dismissAll')}
              </Button>
            </div>
          )}

          {skippedVerifiedCount > 0 && (
            <p className="text-xs text-muted-foreground">
              {t('detail.suggestSkippedVerified', { count: String(skippedVerifiedCount) })}
            </p>
          )}
        </ProposalSurface>
      )}

      {editing ? (
        <form className="space-y-3" onSubmit={handleSaveManual} data-testid="crm-cf-edit-form">
          {definitions.map((def) => {
            const inputId = `crm-cf-input-${def.id}`;
            const val = drafts[def.id] ?? '';
            const err = fieldErrors[def.id];
            return (
              <div key={def.id} className="space-y-1">
                <div className="flex items-center gap-1.5">
                  <Label htmlFor={inputId} className="text-xs font-medium text-foreground">
                    {def.name}
                  </Label>
                  {def.dataClass === 'pii' && <Badge variant="warning">{t('detail.piiBadge')}</Badge>}
                </div>
                {def.fieldType === 'select' ? (
                  <NativeSelect
                    id={inputId}
                    size="sm"
                    value={val}
                    onChange={(e) => setDrafts((prev) => ({ ...prev, [def.id]: e.target.value }))}
                    data-testid={`crm-cf-input-${def.key}`}
                  >
                    <NativeSelectOption value="">{t('detail.selectPlaceholder')}</NativeSelectOption>
                    {(def.options ?? []).map((opt) => (
                      <NativeSelectOption key={opt.key} value={opt.key}>
                        {opt.label}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                ) : def.fieldType === 'boolean' ? (
                  <NativeSelect
                    id={inputId}
                    size="sm"
                    value={val}
                    onChange={(e) => setDrafts((prev) => ({ ...prev, [def.id]: e.target.value }))}
                    data-testid={`crm-cf-input-${def.key}`}
                  >
                    <NativeSelectOption value="">{t('detail.clearValue')}</NativeSelectOption>
                    <NativeSelectOption value="true">{t('detail.yes')}</NativeSelectOption>
                    <NativeSelectOption value="false">{t('detail.no')}</NativeSelectOption>
                  </NativeSelect>
                ) : def.fieldType === 'date' ? (
                  <DateInput
                    id={inputId}
                    value={val}
                    onChange={(next) => setDrafts((prev) => ({ ...prev, [def.id]: next }))}
                    data-testid={`crm-cf-input-${def.key}`}
                  />
                ) : (
                  <Input
                    id={inputId}
                    maxLength={def.fieldType === 'text' ? CRM_CUSTOM_FIELD_TEXT_MAX : 32}
                    inputMode={
                      def.fieldType === 'number'
                        ? 'numeric'
                        : def.fieldType === 'decimal'
                          ? 'decimal'
                          : 'text'
                    }
                    value={val}
                    onChange={(e) => setDrafts((prev) => ({ ...prev, [def.id]: e.target.value }))}
                    data-testid={`crm-cf-input-${def.key}`}
                  />
                )}
                {err && <ErrorText>{err}</ErrorText>}
              </div>
            );
          })}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              loading={setValuesMutation.isPending}
              data-testid="crm-cf-save-values"
            >
              {t('detail.save')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              disabled={setValuesMutation.isPending}
              onClick={() => {
                setEditing(false);
                setFieldErrors({});
              }}
            >
              {t('detail.cancel')}
            </Button>
          </div>
        </form>
      ) : (
        <dl className="space-y-2.5 text-sm" data-testid="crm-cf-display-list">
          {definitions.map((def) => {
            const rec = valueByFieldId.get(def.id);
            const shown = displayValueOf(def, rec?.value ?? null, fmtOpts);
            const isEmpty = !rec || rec.value === null;
            return (
              <div key={def.id} className="space-y-0.5" data-testid={`crm-cf-value-${def.key}`}>
                <dt className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span>{def.name}</span>
                  {def.dataClass === 'pii' && <Badge variant="warning">{t('detail.piiBadge')}</Badge>}
                  {!isEmpty && rec?.humanVerifiedAt !== null && (
                    <Badge variant="outline" data-testid={`crm-cf-verified-${def.key}`}>
                      {t('detail.humanVerified')}
                    </Badge>
                  )}
                  {!isEmpty && rec?.source === 'ai_accepted' && (
                    <Badge variant="secondary" data-testid={`crm-cf-ai-badge-${def.key}`}>
                      {t('detail.aiAccepted')}
                    </Badge>
                  )}
                </dt>
                <dd className={isEmpty ? 'text-xs text-muted-foreground' : 'break-words font-medium text-foreground'}>
                  {shown}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
    </Card>
  );
}
