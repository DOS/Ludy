// SPDX-License-Identifier: AGPL-3.0-only
// The numbers of the org's bank accounts, a card in Settings with the finance module (#2183, after #2142): owners and
// admins record the digits a bank statement names on a bank account (112 or a sub-account under it), so a statement that
// arrives by email or in the Inbox finds its account without a bank feed. Nothing is paid or posted here; a statement
// still waits for a member to import it. The server enforces every rule (digits only, one number per bank account of the
// org) and the screen shows its reason. Recording a number, or replacing its bank, needs a fresh second factor (#6816): the
// kernel answers STEP_UP_REQUIRED, the screen asks for a code and repeats the same request (the same idempotency key).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { isGlobalPack, vietnamToday, type BankAccountNumberView, type LegalEntity } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { DuplicateHint } from '../components/form-panel.tsx';
import { FormDialog } from '../components/form-dialog.tsx';
import { ErrorText, Field, focusFirstInvalid, LoadError, RowsSkeleton, useFieldErrors } from '../components/ui.tsx';
import { StepUpDialog } from '../components/two-factor.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient, type client } from '../lib/api.ts';
import { accountLabel, type ChartAccount } from '../lib/accounts.ts';
import { bankAccountChoices } from '../lib/bank-feeds.ts';
import { duplicateBankNumber } from '../lib/duplicates.ts';
import { BankSelect, bankLabel } from '../components/bank-select.tsx';
import { bankByCode } from '@ludy/l10n-vn';

// The bank's label from the list, or undefined for a code the list does not hold.
const bankLabelOf = (code: string): string | undefined => {
  const bank = bankByCode(code);
  return bank ? bankLabel(bank) : undefined;
};

const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.bankAccountNumbers.list.key() });

type RecordNumberInput = Parameters<typeof client.bankAccountNumbers.set>[0];

// Recording a number is R3 (#6816). A refused attempt (STEP_UP_REQUIRED) is kept, a code is asked for in a dialog, and the verified retry sends the very same request, idempotency key included, so it can never record twice.
// The step-up dialog is returned to be rendered NEXT TO the form dialog, never inside it: a submit of the code's own form would otherwise bubble through the React tree to the form dialog's onSubmit and send the record again.
export function useRecordNumber(onDone: () => void) {
  const t = useTranslations('bankAccountNumbers');
  const set = useMutation(
    orpc.bankAccountNumbers.set.mutationOptions({
      onSuccess: async () => {
        await refresh();
        onDone();
      },
    }),
  );
  const [attempt, setAttempt] = useState<RecordNumberInput | null>(null);
  const needsStepUp = attempt !== null && set.error !== null && isStepUpRequired(set.error);
  return {
    set,
    record: (input: Omit<RecordNumberInput, 'idempotencyKey'>) => {
      const next: RecordNumberInput = { ...input, idempotencyKey: crypto.randomUUID() };
      setAttempt(next);
      set.mutate(next);
    },
    // Every refusal but the one the dialog answers.
    error: set.error !== null && !isStepUpRequired(set.error) ? set.error : null,
    stepUpDialog: (
      <StepUpDialog
        open={needsStepUp}
        action={t('stepUp')}
        onVerified={async () => {
          if (attempt) await set.mutateAsync(attempt).catch(() => undefined);
        }}
        onCancel={() => {
          setAttempt(null);
          set.reset();
        }}
      />
    ),
  };
}

export function AddBankNumberDialog({
  bankAccounts,
  entities,
  numbers,
  international,
  onClose,
}: {
  bankAccounts: readonly ChartAccount[];
  entities: readonly LegalEntity[];
  numbers: readonly BankAccountNumberView[];
  international?: boolean | undefined;
  onClose: () => void;
}) {
  const t = useTranslations('bankAccountNumbers');
  const defaultEntity = entities.find((e) => e.isDefault) ?? entities[0];
  const [bankAccount, setBankAccount] = useState('');
  const [number, setNumber] = useState('');
  const [legalEntityId, setLegalEntityId] = useState(defaultEntity?.id ?? '');
  const [bankCode, setBankCode] = useState('');
  const bankId = useId();
  const bankCodeId = useId();
  const numberId = useId();
  const fields = useFieldErrors<'bankAccount' | 'number'>((name) => {
    if (name === 'bankAccount') return bankAccount ? null : t('bankAccountNeeded');
    return number.trim() ? null : t('numberNeeded');
  });
  const several = entities.length > 1;
  const switchedEntity = several && Boolean(international) && Boolean(legalEntityId) && legalEntityId !== defaultEntity?.id;
  const entityChart = useQuery({
    ...orpc.accounts.list.queryOptions({ input: { legalEntityId } }),
    enabled: switchedEntity,
  });
  const effectiveAccounts = switchedEntity ? (entityChart.data ?? []) : bankAccounts;
  const choices = bankAccountChoices(
    effectiveAccounts,
    undefined,
    international !== undefined ? { international } : undefined,
  );
  // The number already recorded, flagged as it is typed: the module refuses a second one, so this saves a round trip.
  const repeated = duplicateBankNumber(numbers, number);
  const { set, record, error, stepUpDialog } = useRecordNumber(onClose);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['bankAccount', 'number'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    if (repeated) return;
    record({ bankAccount, accountNumber: number.trim(), ...(bankCode ? { bankCode } : {}), ...(several && legalEntityId ? { legalEntityId } : {}) });
  };
  return (
    <>
      <FormDialog
        title={t('addTitle')}
        description={t('addHint')}
        label={t('form')}
        busy={set.isPending}
        dirty={number.trim() !== '' || bankAccount !== '' || bankCode !== '' || legalEntityId !== (defaultEntity?.id ?? '')}
        submitLabel={t('add')}
        submitDisabled={repeated !== null}
        onClose={onClose}
        onSubmit={submit}
      >
        {/* The number first: it is what the owner has in front of them (the statement). */}
        <Field id={numberId} label={t('number')} error={fields.of('number')}>
          {(control) => (
            <Input
              {...control}
              autoFocus
              className="font-mono max-md:min-h-11 pointer-coarse:min-h-11"
              inputMode="numeric"
              autoComplete="off"
              placeholder={t('numberPlaceholder')}
              value={number}
              onChange={(e) => {
                setNumber(e.target.value);
                fields.edit('number');
              }}
            />
          )}
        </Field>
        <DuplicateHint testId="bank-number-duplicate">{repeated ? t('duplicate', { account: repeated.bankAccount }) : null}</DuplicateHint>
        <Field id={bankId} label={t('bankAccount')} error={fields.of('bankAccount')}>
          {(control) => (
            <NativeSelect
              {...control}
              className="max-md:min-h-11 pointer-coarse:min-h-11"
              value={bankAccount}
              onChange={(e) => {
                setBankAccount(e.target.value);
                fields.edit('bankAccount');
              }}
            >
              <NativeSelectOption value="">{t('chooseBankAccount')}</NativeSelectOption>
              {choices.map((a) => (
                <NativeSelectOption key={a.code} value={a.code}>
                  {accountLabel(a)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
        </Field>
        <div className="space-y-1">
          <Label htmlFor={bankCodeId}>{t('bank')}</Label>
          <BankSelect id={bankCodeId} value={bankCode} onChange={setBankCode} />
        </div>
        <p className="text-xs text-subtle-foreground">{t('bankHint')}</p>
        {several && (
          <Field label={t('legalEntity')}>
            {(control) => (
              <NativeSelect
                {...control}
                className="max-md:min-h-11 pointer-coarse:min-h-11"
                value={legalEntityId}
                onChange={(e) => {
                  setLegalEntityId(e.target.value);
                  if (international) setBankAccount('');
                }}
              >
                {entities.map((e) => (
                  <NativeSelectOption key={e.id} value={e.id}>
                    {e.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
        )}
        {switchedEntity && entityChart.error && !entityChart.data ? (
          <LoadError error={entityChart.error} refetch={entityChart.refetch} isFetching={entityChart.isFetching} />
        ) : (
          choices.length === 0 &&
          !entityChart.isLoading && (
            <p className="text-xs text-subtle-foreground">
              {international ? t('noBankAccountsIntl') : t('noBankAccounts')}
            </p>
          )
        )}
        {error && <ErrorText>{errorMessage(error)}</ErrorText>}
      </FormDialog>
    {stepUpDialog}
    </>
  );
}

// The bank of a number already recorded (#6709): the same number on the same account recorded again with the bank, which the module turns into a replace of the record.
function ChangeBankDialog({ number, onClose }: { number: BankAccountNumberView; onClose: () => void }) {
  const t = useTranslations('bankAccountNumbers');
  const [bankCode, setBankCode] = useState(number.bankCode ?? '');
  const bankCodeId = useId();
  const { set, record, error, stepUpDialog } = useRecordNumber(onClose);
  return (
    <>
      <FormDialog
        title={t('changeBankTitle')}
        description={t('changeBankHint')}
        label={t('changeBankTitle')}
        busy={set.isPending}
        dirty={bankCode !== (number.bankCode ?? '')}
        submitLabel={t('saveBank')}
        submitDisabled={bankCode === (number.bankCode ?? '')}
        onClose={onClose}
        onSubmit={(event) => {
          event.preventDefault();
          if (bankCode === (number.bankCode ?? '')) return;
          // The empty choice says no bank on purpose (#6732): null removes the bank on record, while leaving the field out would keep it.
          record({ bankAccount: number.bankAccount, accountNumber: number.accountNumber, legalEntityId: number.legalEntityId, bankCode: bankCode === '' ? null : bankCode });
        }}
      >
        <p className="font-mono text-sm">{number.accountNumber}</p>
        <div className="space-y-1">
          <Label htmlFor={bankCodeId}>{t('bank')}</Label>
          <BankSelect id={bankCodeId} value={bankCode} emptyLabel={t('noBank')} onChange={setBankCode} />
        </div>
        {error && <ErrorText>{errorMessage(error)}</ErrorText>}
      </FormDialog>
    {stepUpDialog}
    </>
  );
}

export function BankAccountNumbersCard({
  canManage,
  isGlobal,
  orgSlug,
}: {
  canManage: boolean;
  isGlobal?: boolean | undefined;
  orgSlug?: string | undefined;
}) {
  const t = useTranslations('bankAccountNumbers');
  const todayYmd = vietnamToday();
  const org = useQuery({ ...orpc.org.get.queryOptions(), enabled: canManage });
  const orgMatchesSlug =
    orgSlug === undefined || org.data?.slug === undefined || org.data.slug === orgSlug;
  const isGlobalOrg =
    isGlobal !== undefined
      ? isGlobal && orgMatchesSlug
      : Boolean(org.data && orgMatchesSlug && isGlobalPack(org.data));
  const numbers = useQuery({ ...orpc.bankAccountNumbers.list.queryOptions(), enabled: canManage && orgMatchesSlug });
  const entities = useQuery({ ...orpc.legalEntities.list.queryOptions(), enabled: canManage && orgMatchesSlug });
  const defaultEntity = (entities.data ?? []).find((e) => e.isDefault) ?? entities.data?.[0];
  const explicitInternational =
    orgMatchesSlug && (isGlobal !== undefined || org.data !== undefined)
      ? isGlobalOrg
      : undefined;
  const chart = useQuery({
    ...(isGlobalOrg
      ? orpc.accounts.list.queryOptions({
          input: defaultEntity?.id ? { legalEntityId: defaultEntity.id } : { date: todayYmd },
        })
      : orpc.accounts.list.queryOptions()),
    enabled: canManage && orgMatchesSlug && (!isGlobalOrg || !entities.isLoading),
  });
  const clear = useMutation(orpc.bankAccountNumbers.clear.mutationOptions({ onSuccess: () => refresh() }));
  const [adding, setAdding] = useState(false);
  const [changing, setChanging] = useState<BankAccountNumberView | null>(null);
  const addButtonRef = useRef<HTMLButtonElement | null>(null);
  const confirmedRemoveRef = useRef(false);
  // Recording a number is the owners' and admins'; nobody else is told anything about it.
  if (!canManage) return null;
  // With several legal entities the same bank account code may carry numbers in each: the row says which entity.
  const scopedEntities = orgMatchesSlug ? (entities.data ?? []) : [];
  const scopedNumbers = orgMatchesSlug ? (numbers.data ?? []) : [];
  const scopedChart = orgMatchesSlug ? (chart.data ?? []) : [];
  const entityNames = new Map(scopedEntities.map((e) => [e.id, e.name] as const));
  const loading = !orgMatchesSlug || numbers.isLoading || chart.isLoading || entities.isLoading;
  const failure = numbers.error ?? chart.error ?? entities.error;
  return (
    <Card className="accounting-entry-reveal block p-4" role="region" aria-label={t('title')}>
      <p className="text-sm font-medium text-muted-foreground">{t('title')}</p>
      <p className="mt-2 text-sm text-muted-foreground">{t('intro')}</p>
      <p className="sr-only" role="status" aria-live="polite" data-testid="bank-account-numbers-live-status">
        {!loading && !failure ? (scopedNumbers.length === 0 ? t('none') : '') : ''}
      </p>
      {loading ? (
        <div aria-busy="true" className="accounting-shimmer" data-testid="bank-account-numbers-skeleton">
          <RowsSkeleton />
        </div>
      ) : failure ? (
        <div className="accounting-panel-reveal mt-3">
          <ErrorText>{errorMessage(failure)}</ErrorText>
        </div>
      ) : (
        <>
          {scopedNumbers.length === 0 ? (
            <p className="accounting-panel-reveal mt-3 text-sm text-subtle-foreground">{t('none')}</p>
          ) : (
            <div className="accounting-table-region">
              <ul className="mt-3 divide-y">
                {scopedNumbers.map((n) => (
                  <li key={n.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                    <p className="text-foreground">
                      <span className="font-mono">{n.accountNumber}</span> <span className="text-subtle-foreground">{t('on', { account: n.bankAccount })}</span>
                      {entityNames.size > 1 && <span className="text-subtle-foreground"> · {entityNames.get(n.legalEntityId) ?? ''}</span>}
                    </p>
                    <span className="text-subtle-foreground">{n.bankCode ? (bankLabelOf(n.bankCode) ?? n.bankCode) : t('noBank')}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => setChanging(n)}
                      aria-label={t('changeBankOf', { number: n.accountNumber })}
                    >
                      {t('changeBank')}
                    </Button>
                    <ConfirmDialog
                      destructive
                      disabled={clear.isPending}
                      onOpenChange={(open) => {
                        if (open) confirmedRemoveRef.current = false;
                      }}
                      finalFocus={() => (confirmedRemoveRef.current ? (addButtonRef.current ?? true) : true)}
                      title={t('removeConfirmTitle')}
                      description={t('removeConfirmDesc', { number: n.accountNumber })}
                      confirm={t('removeConfirmBtn')}
                      render={
                        <Button
                          loading={clear.isPending && clear.variables?.id === n.id}
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                          aria-label={t('removeOf', { number: n.accountNumber })}
                        />
                      }
                      onConfirm={() => {
                        if (!clear.isPending) {
                          confirmedRemoveRef.current = true;
                          clear.mutate({ id: n.id, idempotencyKey: crypto.randomUUID() });
                        }
                      }}
                    >
                      {t('remove')}
                    </ConfirmDialog>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {clear.error && (
            <div className="accounting-panel-reveal mt-2">
              <ErrorText>{errorMessage(clear.error)}</ErrorText>
            </div>
          )}
          <div className="mt-4">
            <Button
              ref={addButtonRef}
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setAdding(true)}
            >
              {t('addTitle')}
            </Button>
          </div>
          {changing && <ChangeBankDialog number={changing} onClose={() => setChanging(null)} />}
          {adding && (
            <AddBankNumberDialog
              bankAccounts={scopedChart}
              entities={scopedEntities}
              numbers={scopedNumbers}
              international={explicitInternational}
              onClose={() => setAdding(false)}
            />
          )}
        </>
      )}
    </Card>
  );
}
