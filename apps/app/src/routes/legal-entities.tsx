// The org's legal entities in Settings (issue #1278): owners and admins see the companies, branches and household
// businesses the org keeps books for, add one, and change one. The default entity is the org itself: its tax code is
// the org's and changes only through the tax code field above it, and its name is the org's: renaming it renames the
// org (#1317). Entities are never deleted. The server enforces
// every rule; the screen only offers what can succeed and shows the server's reason otherwise.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { LEGAL_ENTITY_KINDS, normalizeTaxCode, type LegalEntity, type LegalEntityKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { FormDialog } from '../components/form-dialog.tsx';
import { ErrorText, Field, FieldError, fieldControl, fieldHintId, focusFirstInvalid, RowsSkeleton, useFieldErrors } from '../components/ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { parentChoices, parentName } from '../lib/legal-entities.ts';

// The shell's switcher lists the entities with books (bookEntities.list), so an added or renamed one shows there too;
// the org's own name (me.get, org.get) follows the default entity's (#1317), and printable voucher sheets embed the
// entity's name and tax code (#14242).
const refresh = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.legalEntities.list.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.bookEntities.list.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.me.get.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.org.get.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.vouchers.printPayload.key() }),
  ]);

interface Draft {
  name: string;
  kind: LegalEntityKind;
  taxCode: string;
  parentId: string;
}
const draftOf = (e: LegalEntity | null): Draft => ({ name: e?.name ?? '', kind: e?.kind ?? 'branch', taxCode: e?.taxCode ?? '', parentId: e?.parentId ?? '' });
const inputOf = (d: Draft) => ({ name: d.name.trim(), kind: d.kind, taxCode: d.taxCode.trim() ? d.taxCode.trim() : null, parentId: d.parentId || null });

// The fields of an entity, for adding one (entity null) or changing one.
function EntityForm({
  entities,
  entity,
  pending,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  entities: readonly LegalEntity[];
  entity: LegalEntity | null;
  pending: boolean;
  submitLabel: string;
  onSubmit: (draft: Draft) => void;
  onCancel?: () => void;
}) {
  const t = useTranslations('legalEntities');
  const tc = useTranslations('common');
  const [draft, setDraft] = useState<Draft>(() => draftOf(entity));
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const lockedTaxCode = entity?.isDefault ?? false;
  // The tax code is checked on leaving the field and on submit, its error under it (#1515); the server checks again.
  const taxCodeId = useId();
  const nameHintId = useId();
  const fields = useFieldErrors<'taxCode'>(() => (!lockedTaxCode && draft.taxCode.trim() && !normalizeTaxCode(draft.taxCode) ? t('taxCodeInvalid') : null));
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['taxCode'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    onSubmit(draft);
  };
  return (
    <form className="mt-2 space-y-2" onSubmit={submit} aria-label={entity ? t('editOf', { name: entity.name }) : t('addTitle')}>
      <Input required maxLength={200} placeholder={t('namePlaceholder')} aria-label={t('name')} aria-describedby={lockedTaxCode ? nameHintId : undefined} value={draft.name} onChange={(e) => set('name', e.target.value)} />
      {lockedTaxCode && (
        <p id={nameHintId} className="text-xs text-subtle-foreground">
          {t('defaultNameHint')}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <NativeSelect className="min-w-0 basis-full sm:min-w-48 sm:flex-1" value={draft.kind} onChange={(e) => set('kind', e.target.value as LegalEntityKind)} aria-label={t('kind')}>
          {LEGAL_ENTITY_KINDS.map((k) => (
            <NativeSelectOption key={k} value={k}>
              {t(`kinds.${k}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <Input
          {...fieldControl(taxCodeId, { hint: lockedTaxCode, error: Boolean(fields.of('taxCode')) })}
          className="w-48 max-w-full font-mono"
          maxLength={20}
          placeholder={t('taxCodePlaceholder')}
          aria-label={t('taxCode')}
          value={draft.taxCode}
          disabled={lockedTaxCode}
          title={lockedTaxCode ? t('defaultTaxCodeHint') : undefined}
          onChange={(e) => {
            set('taxCode', e.target.value);
            fields.edit('taxCode');
          }}
          onBlur={(e) => fields.blur('taxCode', e.target.value)}
        />
      </div>
      <FieldError id={taxCodeId}>{fields.of('taxCode')}</FieldError>
      {lockedTaxCode && (
        <p id={fieldHintId(taxCodeId)} className="text-xs text-subtle-foreground">
          {t('defaultTaxCodeHint')}
        </p>
      )}
      <NativeSelect className="w-full" value={draft.parentId} onChange={(e) => set('parentId', e.target.value)} aria-label={t('parent')}>
        <NativeSelectOption value="">{t('noParent')}</NativeSelectOption>
        {parentChoices(entities, entity?.id ?? null).map((e) => (
          <NativeSelectOption key={e.id} value={e.id}>
            {e.taxCode ? `${e.name} (${e.taxCode})` : e.name}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <div className="flex gap-2">
        <Button loading={pending} type="submit" variant="outline" size="sm" disabled={pending || !draft.name.trim()}>
          {submitLabel}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {tc('cancel')}
          </Button>
        )}
      </div>
    </form>
  );
}

// The way to the books of a household business (#2517); a component of its own, so the router is read only for an entity of that kind.
function HouseholdLink({ id }: { id: string }) {
  const t = useTranslations('legalEntities');
  const { slug } = useParams({ strict: false }) as { slug?: string };
  if (!slug) return null;
  return (
    <Link to="/$slug/household" params={{ slug }} className="text-sm text-link hover:underline" data-testid={`household-link-${id}`}>
      {t('booksLink')}
    </Link>
  );
}

function EntityRow({ entity, entities }: { entity: LegalEntity; entities: readonly LegalEntity[] }) {
  const t = useTranslations('legalEntities');
  const [editing, setEditing] = useState(false);
  const update = useMutation(
    orpc.legalEntities.update.mutationOptions({
      onSuccess: async () => {
        setEditing(false);
        await refresh();
      },
    }),
  );
  const parent = parentName(entities, entity);
  return (
    <li className="py-2 text-sm">
      {editing ? (
        <EntityForm
          entities={entities}
          entity={entity}
          pending={update.isPending}
          submitLabel={t('save')}
          onSubmit={(d) => update.mutate({ legalEntityId: entity.id, ...inputOf(d) })}
          onCancel={() => {
            setEditing(false);
            update.reset();
          }}
        />
      ) : (
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-2 text-foreground">
              <span className="truncate">{entity.name}</span>
              {entity.isDefault && <Badge variant="brand">{t('default')}</Badge>}
            </p>
            <p className="break-words text-xs text-subtle-foreground">
              {t(`kinds.${entity.kind}`)} · {entity.taxCode ? <span className="font-mono">{entity.taxCode}</span> : t('noTaxCode')}
              {parent ? ` · ${t('under', { parent })}` : null}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {entity.kind === 'household' && <HouseholdLink id={entity.id} />}
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(true)} aria-label={t('editOf', { name: entity.name })}>
              {t('edit')}
            </Button>
          </div>
        </div>
      )}
      {update.error && <ErrorText>{errorMessage(update.error)}</ErrorText>}
    </li>
  );
}

// Adding an entity is a dialog behind a button (#3608): the name first, then the kind, the tax code and the parent.
export function AddEntityDialog({ entities, onClose }: { entities: readonly LegalEntity[]; onClose: () => void }) {
  const t = useTranslations('legalEntities');
  const [draft, setDraft] = useState<Draft>(() => draftOf(null));
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const create = useMutation(
    orpc.legalEntities.create.mutationOptions({
      onSuccess: async () => {
        await refresh();
        onClose();
      },
    }),
  );
  // The tax code is checked on leaving the field and on submit, its error under it (#1515); the server checks again.
  const fields = useFieldErrors<'taxCode'>(() => (draft.taxCode.trim() && !normalizeTaxCode(draft.taxCode) ? t('taxCodeInvalid') : null));
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft.name.trim()) return;
    if (!fields.checkAll(['taxCode'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    create.mutate(inputOf(draft));
  };
  return (
    <FormDialog title={t('addTitle')} busy={create.isPending} dirty={draft.name.trim() !== '' || draft.taxCode.trim() !== '' || draft.kind !== 'branch' || draft.parentId !== ''} submitLabel={t('add')} submitDisabled={!draft.name.trim()} onClose={onClose} onSubmit={submit}>
      <Field label={t('name')}>
        {(control) => <Input {...control} required maxLength={200} placeholder={t('namePlaceholder')} value={draft.name} onChange={(e) => set('name', e.target.value)} />}
      </Field>
      <Field label={t('kind')}>
        {(control) => (
          <NativeSelect {...control} value={draft.kind} onChange={(e) => set('kind', e.target.value as LegalEntityKind)}>
            {LEGAL_ENTITY_KINDS.map((k) => (
              <NativeSelectOption key={k} value={k}>
                {t(`kinds.${k}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Field label={t('taxCode')} error={fields.of('taxCode')}>
        {(control) => (
          <Input
            {...control}
            className="font-mono"
            maxLength={20}
            placeholder={t('taxCodePlaceholder')}
            value={draft.taxCode}
            onChange={(e) => {
              set('taxCode', e.target.value);
              fields.edit('taxCode');
            }}
            onBlur={(e) => fields.blur('taxCode', e.target.value)}
          />
        )}
      </Field>
      <Field label={t('parent')}>
        {(control) => (
          <NativeSelect {...control} value={draft.parentId} onChange={(e) => set('parentId', e.target.value)}>
            <NativeSelectOption value="">{t('noParent')}</NativeSelectOption>
            {parentChoices(entities, null).map((e) => (
              <NativeSelectOption key={e.id} value={e.id}>
                {e.taxCode ? `${e.name} (${e.taxCode})` : e.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </Field>
      {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
    </FormDialog>
  );
}

// Owners and admins only: the list itself is theirs (kernel.legal_entity.list).
export function LegalEntitiesCard() {
  const t = useTranslations('legalEntities');
  const entities = useQuery(orpc.legalEntities.list.queryOptions());
  const [adding, setAdding] = useState(false);
  return (
    <Card className="block min-w-0 p-4" role="region" aria-label={t('title')}>
      <p className="text-sm font-medium text-muted-foreground">{t('title')}</p>
      <p className="mt-2 text-sm text-muted-foreground">{t('intro')}</p>
      {entities.isLoading ? (
        <RowsSkeleton />
      ) : entities.error ? (
        <ErrorText>{errorMessage(entities.error)}</ErrorText>
      ) : (
        <>
          <ul className="mt-3 divide-y">
            {(entities.data ?? []).map((e) => (
              <EntityRow key={`${e.id}:${e.updatedAt}`} entity={e} entities={entities.data ?? []} />
            ))}
          </ul>
          <div className="mt-4">
            <Button type="button" variant="outline" size="sm" onClick={() => setAdding(true)}>
              {t('addTitle')}
            </Button>
          </div>
          {adding && <AddEntityDialog entities={entities.data ?? []} onClose={() => setAdding(false)} />}
        </>
      )}
    </Card>
  );
}
