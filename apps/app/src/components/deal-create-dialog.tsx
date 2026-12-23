// SPDX-License-Identifier: AGPL-3.0-only
// Clarify-style 2-column Create Deal modal (#10329): structured 2-column layout with colored open-stage selector,
// inline "+ Thêm \"<query>\"" contact creation via PartyPicker, optional initial note posted non-fatally after deal
// creation, and Apollo-style "Lưu & tạo tiếp" (keeps chosen stage and owner while resetting title/amount/party/note).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CRM_ACTIVITY_SUMMARY_MAX,
  DEAL_TITLE_MAX,
  zDealAmount,
  type PartyChoice,
  type PipelineStage,
  type SalesPipeline,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { AmountInput } from './amount-input.tsx';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { PartyPicker, refreshDeals, type Member } from './deal-form.tsx';
import { ErrorText, Field, focusFirstInvalid, useFieldErrors } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { parseDealAmountInput } from '../lib/deal-board.ts';
import { stageVisualStyle } from '../lib/deal-stage-style.ts';
import { activePipelinesOf, defaultPipelineOf, normalizePipelines, stagesForPipeline } from '../lib/pipelines.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

type FormField = 'title' | 'party' | 'referredBy' | 'amount';
type SubmitMode = 'close' | 'another';

export interface CreateDealDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  members: readonly Member[];
  stages?: readonly PipelineStage[] | undefined;
  pipelines?: readonly SalesPipeline[] | undefined;
  initialPipelineId?: string | null | undefined;
  presetParty?: PartyChoice | null | undefined;
  initialStageId?: string | null | undefined;
  baseCurrency?: string | undefined;
}

interface CreateDealMutationInput {
  mode: SubmitMode;
  partyId: string;
  title: string;
  amount: string;
  expectedClose: string | null;
  referredByPartyId: string | null;
  pipelineId?: string | undefined;
  stageId?: string | undefined;
  ownerUserId?: string | null | undefined;
  initialNote: string;
}

interface CreateDealMutationResult {
  mode: SubmitMode;
  title: string;
  noteFailed: boolean;
}

function CreateDealDialogBody({
  members,
  stages,
  pipelines,
  initialPipelineId,
  presetParty,
  initialStageId,
  baseCurrency,
  onClose,
}: {
  members: readonly Member[];
  stages: readonly PipelineStage[];
  pipelines: readonly SalesPipeline[];
  initialPipelineId: string | null;
  presetParty: PartyChoice | null;
  initialStageId: string | null;
  baseCurrency: string;
  onClose: () => void;
}) {
  const t = useTranslations('deals');
  const formRef = useRef<HTMLFormElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (focusTimerRef.current !== null) clearTimeout(focusTimerRef.current);
    },
    [],
  );

  const activePipelines = activePipelinesOf(pipelines);
  const hasMultiplePipelines = activePipelines.length >= 2;
  const defaultPipeline = defaultPipelineOf(activePipelines);
  const initialStagePipeline = initialStageId ? stages.find((s) => s.id === initialStageId)?.pipelineId ?? null : null;
  const [pickedPipelineId, setPickedPipelineId] = useState<string | null>(
    () => initialStagePipeline ?? initialPipelineId ?? defaultPipeline?.id ?? null,
  );
  const selectedPipelineId = hasMultiplePipelines
    ? (pickedPipelineId && activePipelines.some((p) => p.id === pickedPipelineId)
        ? pickedPipelineId
        : (defaultPipeline?.id ?? null))
    : (initialPipelineId && activePipelines.some((p) => p.id === initialPipelineId)
        ? initialPipelineId
        : (defaultPipeline?.id ?? initialPipelineId ?? null));

  const needsPipelineStages =
    Boolean(selectedPipelineId) &&
    !stages.some((s) => s.pipelineId === selectedPipelineId);
  const pipelineStagesQuery = useQuery({
    ...orpc.crm.pipeline.stages.queryOptions({
      input: selectedPipelineId ? { pipelineId: selectedPipelineId } : {},
    }),
    enabled: needsPipelineStages,
  });
  const effectiveStages = needsPipelineStages
    ? (pipelineStagesQuery.data ?? [])
    : stagesForPipeline(stages, selectedPipelineId);
  const openStages = effectiveStages.filter((s) => s.kind === 'open');
  const [pickedStageId, setPickedStageId] = useState<string | null>(() => initialStageId);
  const selectedStageId =
    pickedStageId && (openStages.length === 0 || openStages.some((s) => s.id === pickedStageId))
      ? pickedStageId
      : (openStages[0]?.id ?? '');

  const [title, setTitle] = useState('');
  const [party, setParty] = useState<PartyChoice | null>(() => presetParty);
  const [referredBy, setReferredBy] = useState<PartyChoice | null>(null);
  const [amount, setAmount] = useState('');
  const [expectedClose, setExpectedClose] = useState('');
  const [ownerUserId, setOwnerUserId] = useState('me');
  const [initialNote, setInitialNote] = useState('');
  const [resetSeq, setResetSeq] = useState(0);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [noteWarning, setNoteWarning] = useState<string | null>(null);
  const [pendingMode, setPendingMode] = useState<SubmitMode | null>(null);

  const fields = useFieldErrors<FormField>((field) => {
    if (field === 'title') return title.trim() ? null : t('form.titleRequired');
    if (field === 'party') return party ? null : t('form.partyRequired');
    if (field === 'referredBy') return referredBy && party && referredBy.id === party.id ? t('form.referrerSameAsCustomer') : null;
    return zDealAmount.safeParse(parseDealAmountInput(amount)).success ? null : t('form.amountInvalid');
  });

  const createDeal = useMutation({
    mutationFn: async (input: CreateDealMutationInput): Promise<CreateDealMutationResult> => {
      const created = await client.crm.deals.create({
        partyId: input.partyId,
        title: input.title,
        amount: input.amount,
        expectedClose: input.expectedClose,
        referredByPartyId: input.referredByPartyId,
        ...(input.pipelineId ? { pipelineId: input.pipelineId } : {}),
        ...(input.stageId ? { stageId: input.stageId } : {}),
        ...(input.ownerUserId !== undefined ? { ownerUserId: input.ownerUserId } : {}),
      });
      let noteFailed = false;
      if (input.initialNote.length > 0) {
        try {
          await client.crm.activities.create({
            partyId: created.partyId,
            dealId: created.id,
            kind: 'note',
            channel: null,
            title: t('form.initialNoteTitle'),
            durationMin: null,
            attendees: [],
            outcome: null,
            summary: input.initialNote,
            nextStepText: null,
            nextStepDueOn: null,
            createNextStepTask: false,
          });
          void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.timeline.key() });
          void queryClient.invalidateQueries({ queryKey: orpc.crm.activities.byParty.key() });
        } catch {
          noteFailed = true;
        }
      }
      return { mode: input.mode, title: created.title, noteFailed };
    },
    onSuccess: (result) => {
      setPendingMode(null);
      refreshDeals();
      if (result.mode === 'another') {
        setStatusMessage(t('form.createdAnother', { title: result.title }));
        setNoteWarning(result.noteFailed ? t('form.noteSaveFailed') : null);
        setTitle('');
        setAmount('');
        setExpectedClose('');
        setReferredBy(null);
        setInitialNote('');
        if (!presetParty) {
          setParty(null);
        }
        setResetSeq((n) => n + 1);
        fields.reset();
        if (focusTimerRef.current !== null) clearTimeout(focusTimerRef.current);
        focusTimerRef.current = setTimeout(() => {
          focusTimerRef.current = null;
          titleRef.current?.focus();
        }, 0);
        return;
      }
      if (result.noteFailed) {
        toast(t('form.noteSaveFailed'), 'error');
      }
      onClose();
    },
    onError: () => {
      setPendingMode(null);
    },
  });

  const runSubmit = (mode: SubmitMode) => {
    const form = formRef.current;
    if (form && hasInvalidDate(form)) {
      form.reportValidity();
      return;
    }
    if (!fields.checkAll(['title', 'party', 'referredBy', 'amount']) || !party) {
      if (form) focusFirstInvalid(form);
      return;
    }
    setStatusMessage(null);
    setNoteWarning(null);
    setPendingMode(mode);
    createDeal.mutate({
      mode,
      partyId: party.id,
      title: title.trim(),
      amount: parseDealAmountInput(amount),
      expectedClose: expectedClose || null,
      referredByPartyId: referredBy?.id ?? null,
      ...(selectedPipelineId ? { pipelineId: selectedPipelineId } : {}),
      stageId: selectedStageId || undefined,
      ownerUserId: ownerUserId === 'me' ? undefined : ownerUserId || null,
      initialNote: initialNote.trim(),
    });
  };

  const handleFormSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    runSubmit('close');
  };

  const handlePickParty = (next: PartyChoice | null) => {
    setParty(next);
    if (next && referredBy && referredBy.id === next.id) {
      setReferredBy(null);
    }
    fields.edit('party');
  };

  return (
    <form
      ref={formRef}
      onSubmit={handleFormSubmit}
      noValidate
      aria-label={t('form.newTitle')}
      className="space-y-4"
    >
      {statusMessage && (
        <div
          role="status"
          data-testid="deal-create-status"
          className="rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-xs font-medium text-foreground"
        >
          {statusMessage}
        </div>
      )}
      {noteWarning && (
        <div
          role="status"
          data-testid="deal-create-note-warning"
          className="rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-foreground"
        >
          {noteWarning}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2" data-testid="deal-create-grid">
        <Field label={t('form.title')} error={fields.of('title')} className="sm:col-span-2">
          {(c) => (
            <Input
              {...c}
              ref={titleRef}
              data-testid="deal-create-title"
              maxLength={DEAL_TITLE_MAX}
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                fields.edit('title');
              }}
            />
          )}
        </Field>

        <Field label={t('form.party')} error={fields.of('party')}>
          {(c) => (
            <PartyPicker
              key={`party-${resetSeq}-${presetParty?.id ?? ''}`}
              value={party}
              locked={presetParty !== null}
              invalid={Boolean(fields.of('party'))}
              describedBy={c['aria-describedby']}
              onPick={handlePickParty}
            />
          )}
        </Field>

        <Field label={t('form.amountWithCurrency', { currency: baseCurrency })} hint={t('form.amountHint')} error={fields.of('amount')}>
          {(c) => (
            <AmountInput
              {...c}
              inputMode="decimal"
              data-testid="deal-create-amount"
              value={amount}
              onChange={(v) => {
                setAmount(v);
                fields.edit('amount');
              }}
            />
          )}
        </Field>

        {hasMultiplePipelines && (
          <Field label={t('form.pipeline')} className="sm:col-span-2">
            {(c) => (
              <NativeSelect
                {...c}
                data-testid="deal-create-pipeline"
                className={`w-full ${PHONE_TARGET}`}
                value={selectedPipelineId ?? ''}
                onChange={(e) => {
                  setPickedPipelineId(e.target.value || null);
                  setPickedStageId(null);
                }}
              >
                {activePipelines.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </NativeSelect>
            )}
          </Field>
        )}

        {openStages.length > 0 && (
          <div className="space-y-1.5 sm:col-span-2">
            <span className="block text-sm font-medium text-foreground">{t('form.stage')}</span>
            <div
              role="group"
              aria-label={t('form.stage')}
              data-testid="deal-create-stages"
              className="flex flex-wrap gap-1.5"
            >
              {openStages.map((s, index) => {
                const style = stageVisualStyle(s.kind, index);
                const active = selectedStageId === s.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    aria-pressed={active}
                    data-testid="deal-create-stage-option"
                    data-stage-id={s.id}
                    onClick={() => setPickedStageId(s.id)}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
                      PHONE_TARGET,
                      style.pill,
                      active ? 'border-foreground/50 ring-2 ring-ring/40' : 'border-transparent opacity-80 hover:opacity-100',
                    )}
                  >
                    <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', style.dot)} />
                    <span>{s.name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <Field label={t('form.expectedClose')}>
          {(c) => <DateInput {...c} value={expectedClose} onChange={setExpectedClose} />}
        </Field>

        <Field label={t('form.owner')}>
          {(c) => (
            <NativeSelect
              {...c}
              className="w-full"
              value={ownerUserId}
              onChange={(e) => setOwnerUserId(e.target.value)}
            >
              <option value="me">{t('form.ownerMe')}</option>
              <option value="">{t('form.ownerNone')}</option>
              {members.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.displayName ?? m.email}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>

        <Field label={t('form.referrer')} error={fields.of('referredBy')} className="sm:col-span-2">
          {(c) => (
            <PartyPicker
              key={`referrer-${resetSeq}`}
              value={referredBy}
              locked={false}
              allowClear
              excludePartyId={party?.id ?? null}
              invalid={Boolean(fields.of('referredBy'))}
              describedBy={c['aria-describedby']}
              label={t('form.referrer')}
              searchPlaceholder={t('form.referrerSearch')}
              resultsLabel={t('form.referrerResults')}
              changeLabel={t('form.changeReferrer')}
              clearLabel={t('form.referrerClear')}
              testIdPrefix="deal-referrer"
              onPick={(p) => {
                setReferredBy(p);
                fields.edit('referredBy');
              }}
            />
          )}
        </Field>

        <Field label={t('form.initialNote')} hint={t('form.initialNoteHint')} className="sm:col-span-2">
          {(c) => (
            <Textarea
              {...c}
              rows={2}
              maxLength={CRM_ACTIVITY_SUMMARY_MAX}
              placeholder={t('form.initialNotePlaceholder')}
              data-testid="deal-create-note"
              value={initialNote}
              onChange={(e) => setInitialNote(e.target.value)}
            />
          )}
        </Field>
      </div>

      {createDeal.error && <ErrorText>{errorMessage(createDeal.error)}</ErrorText>}

      <DialogFooter className="border-t border-border/60 pt-3">
        <Button
          type="button"
          variant="ghost"
          className={PHONE_TARGET}
          disabled={createDeal.isPending}
          onClick={onClose}
        >
          {t('form.cancel')}
        </Button>
        <Button
          type="button"
          variant="outline"
          className={PHONE_TARGET}
          data-testid="deal-create-another"
          loading={pendingMode === 'another'}
          disabled={createDeal.isPending}
          onClick={() => runSubmit('another')}
        >
          {t('form.saveAndCreateAnother')}
        </Button>
        <Button
          type="submit"
          className={PHONE_TARGET}
          data-testid="deal-create-submit"
          loading={pendingMode === 'close'}
          disabled={createDeal.isPending}
        >
          {t('form.createDeal')}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function CreateDealDialog({
  open,
  onOpenChange,
  members,
  stages: stagesProp,
  pipelines: pipelinesProp,
  initialPipelineId = null,
  presetParty = null,
  initialStageId = null,
  baseCurrency: baseCurrencyProp,
}: CreateDealDialogProps) {
  const t = useTranslations('deals');
  const common = useTranslations('common');
  const pipelinesQuery = useQuery({
    ...orpc.crm.pipeline.list.queryOptions({ input: {} }),
    enabled: open && pipelinesProp === undefined,
  });
  const stagesQuery = useQuery({
    ...orpc.crm.pipeline.stages.queryOptions({ input: {} }),
    enabled: open && stagesProp === undefined,
  });
  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: open && baseCurrencyProp === undefined,
  });
  const pipelines = pipelinesProp ?? normalizePipelines(pipelinesQuery.data);
  const stages = stagesProp ?? stagesQuery.data ?? [];
  const baseCurrency = baseCurrencyProp ?? orgQuery.data?.baseCurrency ?? 'VND';

  return (
    <Dialog open={open} disablePointerDismissal onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="sm:max-w-2xl"
        data-testid="deal-create-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('form.newTitle')}</DialogTitle>
          <DialogDescription>{t('sheet.newHint')}</DialogDescription>
        </DialogHeader>
        {open && (
          <CreateDealDialogBody
            key={`${initialPipelineId ?? ''}:${initialStageId ?? ''}:${presetParty?.id ?? ''}`}
            members={members}
            stages={stages}
            pipelines={pipelines}
            initialPipelineId={initialPipelineId}
            presetParty={presetParty}
            initialStageId={initialStageId}
            baseCurrency={baseCurrency}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
