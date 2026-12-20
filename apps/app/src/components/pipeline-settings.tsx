// SPDX-License-Identifier: AGPL-3.0-only
// The pipeline's stages for owners and admins (#2226, #9551, #10660, docs/plan/crm.md step K2): clean card rows with
// semantic color dots, native drag-and-drop handle + accessible arrow reorder buttons, unified Name + win-probability
// form with a single contextual Save button, read-only 100%/0% badges for Won/Lost, open vs closed section split,
// optional deal-count delete protection, and capacity indicator (N / 12).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  PIPELINE_STAGE_MAX,
  PIPELINE_STAGE_NAME_MAX,
  STAGE_WIN_PROBABILITY_MAX,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText, Field } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { stageVisualStyle } from '../lib/deal-stage-style.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { refreshDeals } from './deal-form.tsx';

const stagesKey = () => orpc.crm.pipeline.stages.queryKey({ input: {} });

export interface PipelineSettingsProps {
  dealCountsByStage?: ReadonlyMap<string, number> | undefined;
  showHeader?: boolean | undefined;
}

// Reorders open stage IDs when dragging `draggedId` onto `targetId`; returns null for no-op drops.
export function reorderStageIds(
  openIds: readonly string[],
  draggedId: string,
  targetId: string,
): string[] | null {
  if (!draggedId || !targetId || draggedId === targetId) return null;
  const from = openIds.indexOf(draggedId);
  const to = openIds.indexOf(targetId);
  if (from < 0 || to < 0 || from === to) return null;
  const next = [...openIds];
  const [moved] = next.splice(from, 1);
  if (!moved) return null;
  next.splice(to, 0, moved);
  return next;
}

function StageRow({
  stage,
  openIndex,
  open,
  dealCount,
  busy,
  isDragging,
  isDragOver,
  onReorder,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  onChange,
  onError,
}: {
  stage: PipelineStage;
  openIndex: number;
  open: readonly PipelineStage[];
  dealCount?: number | undefined;
  busy: boolean;
  isDragging: boolean;
  isDragOver: boolean;
  onReorder: (stageIds: string[]) => void;
  onDragStart: (e: DragEvent<HTMLElement>) => void;
  onDragOver: (e: DragEvent<HTMLLIElement>) => void;
  onDragLeave: (e: DragEvent<HTMLLIElement>) => void;
  onDrop: (e: DragEvent<HTMLLIElement>) => void;
  onDragEnd: () => void;
  onChange: (stages: PipelineStage[]) => void;
  onError: (error: unknown) => void;
}) {
  const t = useTranslations('deals.pipeline');
  const rowRef = useRef<HTMLLIElement>(null);
  const [name, setName] = useState(stage.name);
  const [probability, setProbability] = useState(String(stage.winProbability));
  // Sync local inputs whenever server stage data updates after reorder or save.
  useEffect(() => setName(stage.name), [stage.name]);
  useEffect(() => setProbability(String(stage.winProbability)), [stage.winProbability]);

  const rename = useMutation(orpc.crm.pipeline.renameStage.mutationOptions({}));
  const setStageProbability = useMutation(orpc.crm.pipeline.setStageProbability.mutationOptions({}));
  const remove = useMutation(orpc.crm.pipeline.removeStage.mutationOptions({ onSuccess: onChange, onError }));

  const isOpen = stage.kind === 'open';
  const style = stageVisualStyle(stage.kind, openIndex);
  const trimmedName = name.trim();
  const nameChanged = trimmedName !== '' && trimmedName !== stage.name;
  // A whole percent from 0 to 100.
  const wanted = /^\d{1,3}$/.test(probability.trim()) ? Number(probability.trim()) : null;
  const probabilityValid = !isOpen || (wanted !== null && wanted <= STAGE_WIN_PROBABILITY_MAX);
  const probabilityChanged = isOpen && probabilityValid && wanted !== stage.winProbability;
  const hasDraftChanges = trimmedName !== stage.name || (isOpen && probability.trim() !== String(stage.winProbability));
  const saving = rename.isPending || setStageProbability.isPending;
  const canSave = (nameChanged || probabilityChanged) && trimmedName !== '' && probabilityValid && !saving && !busy;

  const at = open.findIndex((s) => s.id === stage.id);
  const hasDeals = dealCount !== undefined && dealCount > 0;

  const shift = (by: -1 | 1) => {
    const ids = open.map((s) => s.id);
    const to = at + by;
    if (at < 0 || to < 0 || to >= ids.length) return;
    [ids[at], ids[to]] = [ids[to]!, ids[at]!];
    onReorder(ids);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    let latest: PipelineStage[] | null = null;
    try {
      if (nameChanged) {
        latest = await rename.mutateAsync({ stageId: stage.id, name: trimmedName });
      }
      if (probabilityChanged && wanted !== null) {
        latest = await setStageProbability.mutateAsync({ stageId: stage.id, winProbability: wanted });
      }
      if (latest) onChange(latest);
    } catch (err) {
      if (latest) onChange(latest);
      onError(err);
    }
  };

  const nameAriaLabel = t(
    stage.kind === 'open' ? 'stageN' : stage.kind === 'won' ? 'won' : 'lost',
    { n: String(openIndex + 1) },
  );

  return (
    <li
      ref={rowRef}
      data-testid="stage-row"
      data-stage-id={stage.id}
      data-stage-kind={stage.kind}
      onDragOver={isOpen ? onDragOver : undefined}
      onDragLeave={isOpen ? onDragLeave : undefined}
      onDrop={isOpen ? onDrop : undefined}
      className={cn(
        'rounded-lg border border-border/80 bg-card px-2.5 py-2 transition-colors',
        isDragging && 'opacity-50',
        isDragOver && 'bg-accent/40 ring-2 ring-primary/50',
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        {isOpen && (
          <span
            draggable={!busy}
            onDragStart={(e) => {
              if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', stage.id);
                if (rowRef.current && typeof e.dataTransfer.setDragImage === 'function') {
                  e.dataTransfer.setDragImage(rowRef.current, 20, 20);
                }
              }
              onDragStart(e);
            }}
            onDragEnd={onDragEnd}
            className="inline-flex cursor-grab items-center text-muted-foreground active:cursor-grabbing"
            title={t('dragHandle', { name: stage.name })}
            aria-hidden="true"
            data-testid="stage-drag-handle"
          >
            <ProjectIcon name="grip" className="size-4" />
          </span>
        )}
        <span className={cn('size-2.5 shrink-0 rounded-full', style.dot)} aria-hidden="true" data-testid="stage-color-dot" />
        <form onSubmit={(e) => void handleSubmit(e)} className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <Input
            className="h-8 min-w-32 flex-1"
            aria-label={nameAriaLabel}
            aria-invalid={trimmedName === '' || undefined}
            maxLength={PIPELINE_STAGE_NAME_MAX}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          {isOpen ? (
            <div className="relative flex shrink-0 items-center">
              <Input
                className="h-8 w-16 pr-5 text-right tabular-nums"
                inputMode="numeric"
                maxLength={3}
                aria-label={t('probabilityFor', { name: stage.name })}
                aria-invalid={!probabilityValid || undefined}
                value={probability}
                onChange={(e) => setProbability(e.target.value)}
              />
              <span className="pointer-events-none absolute right-2 text-xs text-muted-foreground" aria-hidden="true">
                %
              </span>
            </div>
          ) : (
            <Badge
              variant={stage.kind === 'won' ? 'secondary' : 'outline'}
              className="shrink-0 tabular-nums"
              data-testid={`stage-fixed-probability-${stage.kind}`}
            >
              {stage.kind === 'won' ? '100%' : '0%'}
            </Badge>
          )}
          {dealCount !== undefined && (
            <Badge variant="outline" className="shrink-0 tabular-nums text-muted-foreground" data-testid="stage-deal-count">
              {t('dealCount', { count: dealCount })}
            </Badge>
          )}
          {hasDraftChanges && (
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              loading={saving}
              disabled={!canSave}
              aria-label={t('saveFor', { name: stage.name })}
            >
              {t('save')}
            </Button>
          )}
        </form>
        {isOpen && (
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className={PHONE_TARGET}
              disabled={at <= 0 || busy}
              aria-label={t('moveUp', { name: stage.name })}
              onClick={() => shift(-1)}
            >
              <ProjectIcon name="arrowUp" className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className={PHONE_TARGET}
              disabled={at >= open.length - 1 || busy}
              aria-label={t('moveDown', { name: stage.name })}
              onClick={() => shift(1)}
            >
              <ProjectIcon name="arrowDown" className="size-3.5" />
            </Button>
            {hasDeals ? (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className={PHONE_TARGET}
                disabled
                aria-label={t('removeFor', { name: stage.name })}
                title={t('cannotRemoveWithDeals', { count: dealCount })}
                data-testid="stage-delete-disabled"
              >
                <ProjectIcon name="trash" className="size-3.5" />
              </Button>
            ) : (
              <ConfirmDialog
                disabled={open.length <= 1 || busy || remove.isPending}
                render={
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    className={`${PHONE_TARGET} text-muted-foreground hover:text-destructive`}
                    disabled={open.length <= 1 || busy || remove.isPending}
                    aria-label={t('removeFor', { name: stage.name })}
                  />
                }
                title={t('removeTitle')}
                description={t('removeDescription', { name: stage.name })}
                confirm={t('removeYes')}
                destructive
                onConfirm={() => remove.mutate({ stageId: stage.id })}
              >
                <ProjectIcon name="trash" className="size-3.5" />
              </ConfirmDialog>
            )}
          </div>
        )}
      </div>
      {isOpen && hasDeals && (
        <p className="mt-1.5 text-xs text-muted-foreground" data-testid="stage-delete-blocked-hint">
          {t('cannotRemoveWithDeals', { count: dealCount })}
        </p>
      )}
    </li>
  );
}

export function PipelineSettings({ dealCountsByStage, showHeader = true }: PipelineSettingsProps = {}) {
  const t = useTranslations('deals.pipeline');
  const stages = useQuery(orpc.crm.pipeline.stages.queryOptions({ input: {} }));
  const [name, setName] = useState('');
  const [failure, setFailure] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  const changed = (next: PipelineStage[]) => {
    setFailure(null);
    queryClient.setQueryData(stagesKey(), next);
    refreshDeals();
  };

  const reorder = useMutation(
    orpc.crm.pipeline.reorderStages.mutationOptions({
      onSuccess: changed,
      onError: setFailure,
      onMutate: () => setBusy(true),
      onSettled: () => setBusy(false),
    }),
  );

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
  const closed = list.filter((s) => s.kind !== 'open');
  const atCapacity = list.length >= PIPELINE_STAGE_MAX;

  const handleDropOn = (targetId: string, e: DragEvent<HTMLLIElement>) => {
    const fallbackId = e.dataTransfer?.getData('text/plain') || null;
    const sourceId = draggedId ?? fallbackId;
    setDraggedId(null);
    setDragOverId(null);
    if (!sourceId || busy) return;
    const nextIds = reorderStageIds(
      open.map((s) => s.id),
      sourceId,
      targetId,
    );
    if (nextIds) reorder.mutate({ stageIds: nextIds });
  };

  return (
    <section aria-label={t('title')} className="space-y-4">
      {showHeader && (
        <div>
          <p className="text-sm font-semibold text-foreground">{t('title')}</p>
          <p className="text-xs text-muted-foreground">{t('hint', { max: String(PIPELINE_STAGE_MAX) })}</p>
        </div>
      )}

      <div className="space-y-2" data-testid="pipeline-open-stages">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{t('openSection')}</h3>
          <span className="text-xs text-muted-foreground tabular-nums" data-testid="stage-capacity">
            {t('capacity', { count: String(list.length), max: String(PIPELINE_STAGE_MAX) })}
          </span>
        </div>
        <ul className="space-y-2">
          {open.map((s, openIndex) => (
            <StageRow
              key={s.id}
              stage={s}
              openIndex={openIndex}
              open={open}
              dealCount={dealCountsByStage?.get(s.id)}
              busy={busy}
              isDragging={draggedId === s.id}
              isDragOver={dragOverId === s.id && draggedId !== null && draggedId !== s.id}
              onReorder={(stageIds) => reorder.mutate({ stageIds })}
              onDragStart={() => setDraggedId(s.id)}
              onDragOver={(e) => {
                if (!draggedId || draggedId === s.id) return;
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                setDragOverId(s.id);
              }}
              onDragLeave={(e) => {
                if (dragOverId === s.id && !e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDragOverId(null);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                handleDropOn(s.id, e);
              }}
              onDragEnd={() => {
                setDraggedId(null);
                setDragOverId(null);
              }}
              onChange={changed}
              onError={setFailure}
            />
          ))}
        </ul>
      </div>

      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && !atCapacity) add.mutate({ name: name.trim() });
        }}
      >
        <Field label={t('addLabel')} className="min-w-48 flex-1">
          {(c) => (
            <Input
              {...c}
              maxLength={PIPELINE_STAGE_NAME_MAX}
              disabled={atCapacity || add.isPending}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <Button type="submit" size="sm" className={PHONE_TARGET} loading={add.isPending} disabled={!name.trim() || atCapacity}>
          <ProjectIcon name="plus" className="size-3.5" />
          {t('add')}
        </Button>
      </form>
      {atCapacity && <p className="text-xs text-muted-foreground">{t('atCapacity', { max: String(PIPELINE_STAGE_MAX) })}</p>}

      {closed.length > 0 && (
        <div className="space-y-2 border-t border-border/60 pt-3" data-testid="pipeline-closed-stages">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{t('closedSection')}</h3>
            <p className="text-xs text-muted-foreground">{t('probabilityFixed')}</p>
          </div>
          <ul className="space-y-2">
            {closed.map((s) => (
              <StageRow
                key={s.id}
                stage={s}
                openIndex={0}
                open={open}
                dealCount={dealCountsByStage?.get(s.id)}
                busy={busy}
                isDragging={false}
                isDragOver={false}
                onReorder={() => undefined}
                onDragStart={() => undefined}
                onDragOver={() => undefined}
                onDragLeave={() => undefined}
                onDrop={() => undefined}
                onDragEnd={() => undefined}
                onChange={changed}
                onError={setFailure}
              />
            ))}
          </ul>
        </div>
      )}

      {(failure ?? stages.error) !== null && (failure ?? stages.error) !== undefined && (
        <ErrorText>{errorMessage(failure ?? stages.error)}</ErrorText>
      )}
    </section>
  );
}
