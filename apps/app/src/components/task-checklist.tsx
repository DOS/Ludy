// SPDX-License-Identifier: AGPL-3.0-only
import { isImeComposing } from '../lib/ime.ts';
import { useMutation } from '@tanstack/react-query';
import {
  TASK_CHECKLIST_STEP_MAX,
  TASK_CHECKLIST_STEPS_MAX,
  countTaskChecklistSteps,
  serializeTaskChecklist,
  type TaskChecklistStep,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { ErrorText } from './ui.tsx';

export function normalizeChecklistSteps(steps: readonly TaskChecklistStep[]): TaskChecklistStep[] {
  return steps.map((step) => ({ text: step.text.trim(), done: step.done }));
}

export function hasBlankChecklistStep(steps: readonly TaskChecklistStep[]): boolean {
  return steps.some((step) => step.text.trim().length === 0);
}

function moveStep(steps: readonly TaskChecklistStep[], from: number, to: number): TaskChecklistStep[] {
  const next = steps.map((step) => ({ ...step }));
  const [moved] = next.splice(from, 1);
  if (moved) next.splice(to, 0, moved);
  return next;
}

export function TaskChecklistBadge({
  steps,
  label,
  className,
}: {
  steps: readonly TaskChecklistStep[] | { done: number; total: number };
  label?: string;
  className?: string;
}) {
  const t = useTranslations('tasks');
  const { done, total } = 'total' in steps ? steps : countTaskChecklistSteps(steps);
  if (total === 0) return null;
  const accessibleLabel = label ?? t('checklistProgress', { done: String(done), total: String(total) });
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            data-testid="task-checklist-badge"
            className={className ?? 'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground'}
            aria-label={accessibleLabel}
          />
        }
      >
        <ProjectIcon name="checklist" className="size-3" />
        <span>
          {done}/{total}
        </span>
      </TooltipTrigger>
      <TooltipContent>{accessibleLabel}</TooltipContent>
    </Tooltip>
  );
}

const ChecklistRows = memo(function ChecklistRows({
  steps,
  idPrefix,
  disabled,
  stepError,
  onToggle,
  onChangeText,
  onCommitText,
  onMove,
  onRemove,
}: {
  steps: readonly TaskChecklistStep[];
  idPrefix: string;
  disabled: boolean;
  stepError?: boolean;
  onToggle: (index: number, checked: boolean) => void;
  onChangeText: (index: number, text: string) => void;
  onCommitText?: (index: number) => void;
  onMove: (from: number, to: number) => void;
  onRemove: (index: number) => void;
}) {
  const t = useTranslations('tasks');
  return (
    <ul className="space-y-1.5">
      {steps.map((step, index) => {
        const invalid = Boolean(stepError && step.text.trim().length === 0);
        return (
          <li key={`${idPrefix}-step-${index}`} className="flex items-center gap-1.5">
            <Checkbox
              checked={step.done}
              disabled={disabled}
              aria-label={t('checklistStepDone', { step: step.text || String(index + 1) })}
              onCheckedChange={(checked) => onToggle(index, checked === true)}
            />
            <Input
              value={step.text}
              disabled={disabled}
              maxLength={TASK_CHECKLIST_STEP_MAX}
              aria-label={t('checklistStepLabel', { n: String(index + 1) })}
              aria-invalid={invalid || undefined}
              className={step.done ? 'h-8 flex-1 text-sm text-muted-foreground line-through' : 'h-8 flex-1 text-sm'}
              onChange={(e) => onChangeText(index, e.target.value)}
              onBlur={onCommitText ? () => onCommitText(index) : undefined}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && onCommitText) {
                  if (isImeComposing(e)) return;
                  e.preventDefault();
                  e.currentTarget.blur();
                }
              }}
            />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-8 shrink-0 max-md:size-11"
                    disabled={disabled || index === 0}
                    aria-label={t('checklistMoveUp')}
                    onMouseDown={(e) => {
                      if (onCommitText) e.preventDefault();
                    }}
                    onClick={() => onMove(index, index - 1)}
                  />
                }
              >
                <ProjectIcon name="arrowUp" className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent>{t('checklistMoveUp')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-8 shrink-0 max-md:size-11"
                    disabled={disabled || index === steps.length - 1}
                    aria-label={t('checklistMoveDown')}
                    onMouseDown={(e) => {
                      if (onCommitText) e.preventDefault();
                    }}
                    onClick={() => onMove(index, index + 1)}
                  />
                }
              >
                <ProjectIcon name="arrowDown" className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent>{t('checklistMoveDown')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-8 shrink-0 max-md:size-11"
                    disabled={disabled}
                    aria-label={t('checklistRemove')}
                    onMouseDown={(e) => {
                      if (onCommitText) e.preventDefault();
                    }}
                    onClick={() => onRemove(index)}
                  />
                }
              >
                <ProjectIcon name="remove" className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent>{t('checklistRemove')}</TooltipContent>
            </Tooltip>
          </li>
        );
      })}
    </ul>
  );
});

const ChecklistAddRow = memo(function ChecklistAddRow({
  atLimit,
  disabled,
  onDraftChange,
  onAdd,
}: {
  atLimit: boolean;
  disabled: boolean;
  onDraftChange?: ((text: string) => void) | undefined;
  onAdd: (trimmedText: string) => void;
}) {
  const t = useTranslations('tasks');
  const [draft, setDraft] = useState('');

  if (atLimit) {
    return <p className="text-xs text-muted-foreground">{t('checklistLimit', { max: String(TASK_CHECKLIST_STEPS_MAX) })}</p>;
  }

  const updateDraft = (text: string) => {
    setDraft(text);
    onDraftChange?.(text);
  };

  const submit = () => {
    const trimmed = draft.trim();
    if (!trimmed || atLimit || disabled) return;
    setDraft('');
    onDraftChange?.('');
    onAdd(trimmed);
  };

  return (
    <div className="flex items-center gap-1.5">
      <Input
        value={draft}
        disabled={disabled}
        maxLength={TASK_CHECKLIST_STEP_MAX}
        placeholder={t('checklistNewStep')}
        aria-label={t('checklistNewStep')}
        className="h-8 flex-1 text-sm"
        onChange={(e) => updateDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            if (isImeComposing(e)) return;
            e.preventDefault();
            submit();
          }
        }}
      />
      <Button type="button" size="sm" variant="outline" disabled={disabled || !draft.trim()} onClick={submit}>
        <ProjectIcon name="plus" className="size-3.5" />
        <span>{t('checklistAdd')}</span>
      </Button>
    </div>
  );
});

export function TaskChecklistEditor({
  value,
  onChange,
  disabled = false,
  stepError = false,
  label,
  idPrefix,
  onDraftChange,
}: {
  value: readonly TaskChecklistStep[];
  onChange: (next: TaskChecklistStep[]) => void;
  // Told what is typed in the new-step box, so a form around the editor knows it holds input that is not saved yet.
  onDraftChange?: (text: string) => void;
  disabled?: boolean;
  stepError?: boolean;
  label?: string;
  idPrefix: string;
}) {
  const t = useTranslations('tasks');
  const { done, total } = countTaskChecklistSteps(value);
  const atLimit = value.length >= TASK_CHECKLIST_STEPS_MAX;

  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const handleToggle = useCallback((index: number, doneValue: boolean) => {
    onChangeRef.current(valueRef.current.map((item, idx) => (idx === index ? { ...item, done: doneValue } : item)));
  }, []);
  const handleChangeText = useCallback((index: number, text: string) => {
    onChangeRef.current(valueRef.current.map((item, idx) => (idx === index ? { ...item, text } : item)));
  }, []);
  const handleMove = useCallback((from: number, to: number) => {
    onChangeRef.current(moveStep(valueRef.current, from, to));
  }, []);
  const handleRemove = useCallback((index: number) => {
    onChangeRef.current(valueRef.current.filter((_, idx) => idx !== index));
  }, []);
  const handleAdd = useCallback((trimmed: string) => {
    onChangeRef.current([...valueRef.current, { text: trimmed.slice(0, TASK_CHECKLIST_STEP_MAX), done: false }]);
  }, []);

  return (
    <div className="space-y-2" data-testid={`${idPrefix}-checklist-editor`}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-subtle-foreground">{label ?? t('checklist')}</span>
        {total > 0 && <TaskChecklistBadge steps={{ done, total }} />}
      </div>
      {value.length > 0 && (
        <ChecklistRows
          steps={value}
          idPrefix={idPrefix}
          disabled={disabled}
          stepError={stepError}
          onToggle={handleToggle}
          onChangeText={handleChangeText}
          onMove={handleMove}
          onRemove={handleRemove}
        />
      )}
      <ChecklistAddRow atLimit={atLimit} disabled={disabled} onDraftChange={onDraftChange} onAdd={handleAdd} />
      {stepError && <p className="text-xs text-destructive">{t('checklistStepRequired')}</p>}
    </div>
  );
}

export function isTaskStaleRevision(error: unknown): boolean {
  const err = error as { code?: unknown; data?: { code?: unknown } } | null | undefined;
  return err?.code === 'TASK_STALE_REVISION' || err?.data?.code === 'TASK_STALE_REVISION';
}

export function taskRevisionPrecondition(revision: number | undefined): { expectedRevision?: number } {
  return typeof revision === 'number' ? { expectedRevision: revision } : {};
}

export const TaskChecklistSection = memo(function TaskChecklistSection({
  taskId,
  checklist,
  revision,
  checkedOut,
  readOnly = false,
}: {
  taskId: string;
  checklist: readonly TaskChecklistStep[];
  revision?: number | undefined;
  checkedOut: boolean;
  readOnly?: boolean;
}) {
  const t = useTranslations('tasks');
  const [steps, setSteps] = useState<TaskChecklistStep[]>(() => checklist.map((step) => ({ ...step })));
  const [isSaving, setIsSaving] = useState(false);
  const taskIdRef = useRef(taskId);
  const stepsRef = useRef<TaskChecklistStep[]>(steps);
  const savedStepsRef = useRef<TaskChecklistStep[]>(checklist.map((step) => ({ ...step })));
  const savedRef = useRef(serializeTaskChecklist(checklist));
  const prevPropChecklistRef = useRef(serializeTaskChecklist(checklist));
  const revisionRef = useRef<number | undefined>(revision);
  const prevPropRevisionRef = useRef<number | undefined>(revision);
  const inFlightRef = useRef(false);
  const activeKeyRef = useRef<string | null>(null);
  const queuedStepsRef = useRef<TaskChecklistStep[] | null>(null);
  const needsInvalidateRef = useRef(false);
  const detachedInFlightKeysRef = useRef(new Set<string>());

  const setStepsSynced = (next: TaskChecklistStep[]) => {
    stepsRef.current = next;
    setSteps(next);
  };

  const invalidateTaskQueries = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.tasks.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.projects.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.notes.key() }),
    ]);

  let startSave!: (normalized: TaskChecklistStep[]) => void;

  const update = useMutation(
    orpc.tasks.update.mutationOptions({
      onSuccess: (result, variables) => {
        if (variables.id !== taskIdRef.current || variables.idempotencyKey !== activeKeyRef.current) {
          if (variables.idempotencyKey) detachedInFlightKeysRef.current.delete(variables.idempotencyKey);
          return invalidateTaskQueries();
        }
        if (typeof result?.revision === 'number' && (revisionRef.current === undefined || result.revision > revisionRef.current)) {
          revisionRef.current = result.revision;
        }
        if (variables.checklist !== undefined) {
          const confirmed = variables.checklist.map((step) => ({ ...step }));
          savedStepsRef.current = confirmed;
          savedRef.current = serializeTaskChecklist(confirmed);
        }
        needsInvalidateRef.current = true;
        const queued = queuedStepsRef.current;
        if (queued !== null) {
          queuedStepsRef.current = null;
          if (serializeTaskChecklist(queued) !== savedRef.current) {
            startSave(queued);
            return;
          }
        }
        activeKeyRef.current = null;
        inFlightRef.current = false;
        setIsSaving(false);
        needsInvalidateRef.current = false;
        return invalidateTaskQueries();
      },
      onError: (err, variables) => {
        if (variables.id !== taskIdRef.current || variables.idempotencyKey !== activeKeyRef.current) {
          const wasDetachedWrite = variables.idempotencyKey
            ? detachedInFlightKeysRef.current.delete(variables.idempotencyKey)
            : false;
          if (isTaskStaleRevision(err) || wasDetachedWrite) {
            void invalidateTaskQueries();
          }
          return;
        }
        queuedStepsRef.current = null;
        activeKeyRef.current = null;
        inFlightRef.current = false;
        setIsSaving(false);
        const fallback = savedStepsRef.current.map((step) => ({ ...step }));
        savedRef.current = serializeTaskChecklist(fallback);
        setStepsSynced(fallback);
        if (isTaskStaleRevision(err) || needsInvalidateRef.current) {
          needsInvalidateRef.current = false;
          void invalidateTaskQueries();
        }
      },
      onSettled: (_data, _err, variables) => {
        if (variables.id !== taskIdRef.current || variables.idempotencyKey !== activeKeyRef.current) {
          if (variables.idempotencyKey) detachedInFlightKeysRef.current.delete(variables.idempotencyKey);
          return;
        }
        queuedStepsRef.current = null;
        activeKeyRef.current = null;
        inFlightRef.current = false;
        setIsSaving(false);
      },
    }),
  );

  startSave = (normalized: TaskChecklistStep[]) => {
    const idempotencyKey = crypto.randomUUID();
    activeKeyRef.current = idempotencyKey;
    inFlightRef.current = true;
    setIsSaving(true);
    update.mutate({
      id: taskId,
      checklist: normalized,
      ...taskRevisionPrecondition(revisionRef.current),
      idempotencyKey,
    });
  };

  const resetMutation = update.reset;

  useEffect(() => {
    const incoming = serializeTaskChecklist(checklist);
    if (taskId !== taskIdRef.current) {
      taskIdRef.current = taskId;
      const hadPendingInvalidate = needsInvalidateRef.current;
      if (inFlightRef.current && activeKeyRef.current !== null) {
        detachedInFlightKeysRef.current.add(activeKeyRef.current);
      }
      inFlightRef.current = false;
      activeKeyRef.current = null;
      queuedStepsRef.current = null;
      needsInvalidateRef.current = false;
      if (hadPendingInvalidate) {
        void invalidateTaskQueries();
      }
      const synced = checklist.map((step) => ({ ...step }));
      savedStepsRef.current = synced;
      savedRef.current = incoming;
      prevPropChecklistRef.current = incoming;
      revisionRef.current = revision;
      prevPropRevisionRef.current = revision;
      setStepsSynced(synced);
      setIsSaving(false);
      resetMutation();
      return;
    }
    const hasPending = update.isPending || isSaving;
    if (!hasPending) {
      const revisionAdvanced =
        typeof revision === 'number' && typeof revisionRef.current === 'number' && revision > revisionRef.current;
      const isStalePropRevision =
        typeof revision === 'number' && typeof revisionRef.current === 'number' && revision < revisionRef.current;
      const propChanged = incoming !== prevPropChecklistRef.current || revisionAdvanced;
      prevPropChecklistRef.current = incoming;
      if (propChanged && incoming !== savedRef.current && !isStalePropRevision) {
        const synced = checklist.map((step) => ({ ...step }));
        savedStepsRef.current = synced;
        savedRef.current = incoming;
        setStepsSynced(synced);
      }
      if (revision !== prevPropRevisionRef.current) {
        prevPropRevisionRef.current = revision;
        if (revision === undefined || revisionRef.current === undefined || revision > revisionRef.current) {
          revisionRef.current = revision;
        }
      }
    }
  }, [taskId, checklist, revision, update.isPending, isSaving, resetMutation]);

  const commit = (next: TaskChecklistStep[]) => {
    if (readOnly) return;
    if (hasBlankChecklistStep(next)) {
      setStepsSynced(savedStepsRef.current.map((step) => ({ ...step })));
      return;
    }
    const normalized = normalizeChecklistSteps(next);
    setStepsSynced(normalized);
    if (inFlightRef.current) {
      queuedStepsRef.current = normalized;
      return;
    }
    startSave(normalized);
  };

  const disabled = checkedOut || readOnly || update.isPending || isSaving;
  const { done, total } = countTaskChecklistSteps(steps);
  const atLimit = steps.length >= TASK_CHECKLIST_STEPS_MAX;

  const commitRef = useRef(commit);
  commitRef.current = commit;
  const setStepsSyncedRef = useRef(setStepsSynced);
  setStepsSyncedRef.current = setStepsSynced;

  const handleToggle = useCallback((index: number, doneValue: boolean) => {
    commitRef.current(stepsRef.current.map((item, idx) => (idx === index ? { ...item, done: doneValue } : item)));
  }, []);

  const handleChangeText = useCallback((index: number, text: string) => {
    setStepsSyncedRef.current(stepsRef.current.map((item, idx) => (idx === index ? { ...item, text } : item)));
  }, []);

  const handleCommitText = useCallback((index: number) => {
    const current = stepsRef.current[index];
    const saved = savedStepsRef.current[index];
    if (!current) return;
    const trimmed = current.text.trim();
    if (!trimmed) {
      setStepsSyncedRef.current(savedStepsRef.current.map((step) => ({ ...step })));
      return;
    }
    if (saved && saved.text === trimmed && saved.done === current.done) {
      if (current.text !== trimmed) {
        setStepsSyncedRef.current(stepsRef.current.map((item, idx) => (idx === index ? { ...item, text: trimmed } : item)));
      }
      return;
    }
    commitRef.current(stepsRef.current.map((item, idx) => (idx === index ? { ...item, text: trimmed } : item)));
  }, []);

  const handleMove = useCallback((from: number, to: number) => {
    commitRef.current(moveStep(stepsRef.current, from, to));
  }, []);

  const handleRemove = useCallback((index: number) => {
    commitRef.current(stepsRef.current.filter((_, idx) => idx !== index));
  }, []);

  const handleAddStep = useCallback((trimmed: string) => {
    commitRef.current([...stepsRef.current, { text: trimmed.slice(0, TASK_CHECKLIST_STEP_MAX), done: false }]);
  }, []);

  return (
    <div className="space-y-3" data-testid="task-checklist-section">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-xs text-subtle-foreground">{t('checklist')}</h2>
          {total > 0 && <TaskChecklistBadge steps={{ done, total }} />}
        </div>
        {(update.isPending || isSaving) && <span className="text-xs text-muted-foreground">{t('checklistSaving')}</span>}
      </div>

      {update.error && <ErrorText>{errorMessage(update.error)}</ErrorText>}

      {steps.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('checklistEmpty')}</p>
      ) : (
        <ChecklistRows
          steps={steps}
          idPrefix="detail"
          disabled={disabled}
          onToggle={handleToggle}
          onChangeText={handleChangeText}
          onCommitText={handleCommitText}
          onMove={handleMove}
          onRemove={handleRemove}
        />
      )}

      {!readOnly && <ChecklistAddRow key={taskId} atLimit={atLimit} disabled={disabled} onAdd={handleAddStep} />}
    </div>
  );
});
