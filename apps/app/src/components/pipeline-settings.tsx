// SPDX-License-Identifier: AGPL-3.0-only
// The pipeline's stages for owners and admins (#2226, docs/plan/crm.md step K2): rename any stage, add, move up or down
// and remove the open ones. Won and Lost stay last and cannot be removed. A stage that still holds deals cannot be
// removed; the server says so and the message shows here. Each open stage also carries its win probability, a whole
// percent the weighted forecast of the board counts (#9551); Won is always 100% and Lost 0%.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { PIPELINE_STAGE_MAX, PIPELINE_STAGE_NAME_MAX, STAGE_WIN_PROBABILITY_MAX, type PipelineStage } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText, Field } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { refreshDeals } from './deal-form.tsx';

const stagesKey = () => orpc.crm.pipeline.stages.queryKey({ input: {} });

function StageRow({
  stage,
  index,
  open,
  busy,
  setBusy,
  onChange,
  onError,
}: {
  stage: PipelineStage;
  index: number;
  open: readonly PipelineStage[];
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onChange: (stages: PipelineStage[]) => void;
  onError: (error: unknown) => void;
}) {
  const t = useTranslations('deals.pipeline');
  const [name, setName] = useState(stage.name);
  const [probability, setProbability] = useState(String(stage.winProbability));
  // The row keeps its place while stages move, so the name is read again when the server's one changes.
  useEffect(() => setName(stage.name), [stage.name]);
  useEffect(() => setProbability(String(stage.winProbability)), [stage.winProbability]);
  const done = { onSuccess: onChange, onError };
  const rename = useMutation(orpc.crm.pipeline.renameStage.mutationOptions(done));
  // One reorder at a time across the rows: the next order is built from the list as it is now.
  const reorder = useMutation(orpc.crm.pipeline.reorderStages.mutationOptions({ ...done, onMutate: () => setBusy(true), onSettled: () => setBusy(false) }));
  const remove = useMutation(orpc.crm.pipeline.removeStage.mutationOptions(done));
  const setStageProbability = useMutation(orpc.crm.pipeline.setStageProbability.mutationOptions(done));
  // A whole percent from 0 to 100, or nothing to save.
  const wanted = /^\d{1,3}$/.test(probability.trim()) ? Number(probability.trim()) : null;
  const probabilityValid = wanted !== null && wanted <= STAGE_WIN_PROBABILITY_MAX;
  const saveProbability = (e: FormEvent) => {
    e.preventDefault();
    if (probabilityValid && wanted !== stage.winProbability) setStageProbability.mutate({ stageId: stage.id, winProbability: wanted });
  };
  const isOpen = stage.kind === 'open';
  const shift = (by: -1 | 1) => {
    const ids = open.map((s) => s.id);
    const at = ids.indexOf(stage.id);
    const to = at + by;
    if (to < 0 || to >= ids.length) return;
    [ids[at], ids[to]] = [ids[to]!, ids[at]!];
    reorder.mutate({ stageIds: ids });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim() && name.trim() !== stage.name) rename.mutate({ stageId: stage.id, name: name.trim() });
  };
  const at = open.findIndex((s) => s.id === stage.id);
  return (
    <li className="flex flex-wrap items-end gap-2" data-testid="stage-row">
      <form onSubmit={submit} className="flex items-end gap-2">
        <Field label={t(stage.kind === 'open' ? 'stageN' : stage.kind === 'won' ? 'won' : 'lost', { n: String(index + 1) })}>
          {(c) => <Input {...c} maxLength={PIPELINE_STAGE_NAME_MAX} value={name} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Button type="submit" size="sm" variant="outline" loading={rename.isPending} disabled={!name.trim() || name.trim() === stage.name}>
          {t('rename')}
        </Button>
      </form>
      {isOpen && (
        <form onSubmit={saveProbability} className="flex items-end gap-2">
          <Field label={t('probability')}>
            {(c) => (
              <Input
                {...c}
                className="w-20 tabular-nums"
                inputMode="numeric"
                aria-label={t('probabilityFor', { name: stage.name })}
                aria-invalid={!probabilityValid || undefined}
                                value={probability}
                onChange={(e) => setProbability(e.target.value)}
              />
            )}
          </Field>
          <Button type="submit" size="sm" variant="outline" loading={setStageProbability.isPending} disabled={!probabilityValid || wanted === stage.winProbability} aria-label={t('saveProbabilityFor', { name: stage.name })}>
            {t('saveProbability')}
          </Button>
        </form>
      )}
      {isOpen && (
        <>
          <Button type="button" size="sm" variant="ghost" disabled={at <= 0 || busy} aria-label={t('moveUp', { name: stage.name })} onClick={() => shift(-1)}>
            ↑
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={at >= open.length - 1 || busy} aria-label={t('moveDown', { name: stage.name })} onClick={() => shift(1)}>
            ↓
          </Button>
          <ConfirmDialog
            render={
              <Button type="button" size="sm" variant="outline" disabled={open.length <= 1}>
                {t('remove')}
              </Button>
            }
            title={t('removeTitle')}
            description={t('removeDescription', { name: stage.name })}
            confirm={t('removeYes')}
            destructive
            onConfirm={() => remove.mutate({ stageId: stage.id })}
          >
            {t('remove')}
          </ConfirmDialog>
        </>
      )}
    </li>
  );
}

export function PipelineSettings() {
  const t = useTranslations('deals.pipeline');
  const stages = useQuery(orpc.crm.pipeline.stages.queryOptions({ input: {} }));
  const [name, setName] = useState('');
  const [failure, setFailure] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const changed = (next: PipelineStage[]) => {
    setFailure(null);
    queryClient.setQueryData(stagesKey(), next);
    refreshDeals();
  };
  const add = useMutation(
    orpc.crm.pipeline.addStage.mutationOptions({
      onSuccess: (next) => {
        setName('');
        changed(next);
      },
      onError: setFailure,
    }),
  );
  const list = stages.data ?? [];
  const open = list.filter((s) => s.kind === 'open');
  return (
    <section aria-label={t('title')} className="space-y-3">
      <div>
        <p className="text-sm font-semibold text-foreground">{t('title')}</p>
        <p className="text-xs text-muted-foreground">{t('hint', { max: String(PIPELINE_STAGE_MAX) })}</p>
        <p className="text-xs text-muted-foreground">{t('probabilityFixed')}</p>
      </div>
      <ul className="space-y-3">
        {list.map((s, i) => (
          <StageRow key={s.id} stage={s} index={i} open={open} busy={busy} setBusy={setBusy} onChange={changed} onError={setFailure} />
        ))}
      </ul>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) add.mutate({ name: name.trim() });
        }}
      >
        <Field label={t('addLabel')}>{(c) => <Input {...c} maxLength={PIPELINE_STAGE_NAME_MAX} value={name} onChange={(e) => setName(e.target.value)} />}</Field>
        <Button type="submit" size="sm" loading={add.isPending} disabled={!name.trim() || list.length >= PIPELINE_STAGE_MAX}>
          {t('add')}
        </Button>
      </form>
      {(failure ?? stages.error) !== null && (failure ?? stages.error) !== undefined && <ErrorText>{errorMessage(failure ?? stages.error)}</ErrorText>}
    </section>
  );
}
