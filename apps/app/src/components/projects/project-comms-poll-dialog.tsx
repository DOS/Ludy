// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18D Slice 3 (Refs #8657, #8654): Quick Poll composer dialog for Project Comms.
import { useMutation } from '@tanstack/react-query';
import {
  PROJECT_COMMS_DEFAULT_CHANNEL_NAME,
  PROJECT_COMMS_DEFAULT_CHANNEL_SLUG,
  PROJECT_COMMS_POLL_OPTIONS_MAX,
  PROJECT_COMMS_POLL_OPTIONS_MIN,
  PROJECT_COMMS_POLL_OPTION_LABEL_MAX,
  PROJECT_COMMS_POLL_QUESTION_MAX,
  type ProjectCommsChannelItem,
  type ProjectCommsPollCreateResult,
} from '@ludy/kernel-contract';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

export type PollDraftValidationResult =
  | { ok: true; cleanQuestion: string; cleanOptions: string[] }
  | { ok: false; reason: 'empty_question' | 'too_few_options' | 'duplicate_options' };

export function validatePollDraft(
  question: string,
  options: readonly string[],
): PollDraftValidationResult {
  const cleanQuestion = question.trim();
  if (!cleanQuestion) {
    return { ok: false, reason: 'empty_question' };
  }
  const cleanOptions = options
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, PROJECT_COMMS_POLL_OPTIONS_MAX);
  if (cleanOptions.length < PROJECT_COMMS_POLL_OPTIONS_MIN) {
    return { ok: false, reason: 'too_few_options' };
  }
  const seen = new Set<string>();
  for (const label of cleanOptions) {
    const key = label.toLowerCase();
    if (seen.has(key)) {
      return { ok: false, reason: 'duplicate_options' };
    }
    seen.add(key);
  }
  return { ok: true, cleanQuestion, cleanOptions };
}

export function ProjectCommsPollDialog({
  open,
  onOpenChange,
  projectId,
  channels,
  defaultChannelId,
  activeThreadId,
  activeThreadTitle,
  initialPostTarget,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  channels: readonly ProjectCommsChannelItem[];
  defaultChannelId: string | null;
  activeThreadId: string | null;
  activeThreadTitle: string | null;
  initialPostTarget?: 'thread' | 'new_thread' | undefined;
  onCreated?: ((res: ProjectCommsPollCreateResult) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');

  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState<string[]>(['', '']);
  const [allowMultiple, setAllowMultiple] = useState(false);
  const [postTarget, setPostTarget] = useState<'thread' | 'new_thread'>('new_thread');
  const [channelId, setChannelId] = useState('');

  const createPollMutation = useMutation(
    orpc.projects.comms.polls.create.mutationOptions({
      onSuccess: async (res) => {
        onOpenChange(false);
        onCreated?.(res);
        await queryClient.invalidateQueries({ queryKey: orpc.projects.comms.key() });
        toast(t('comms.pollCreatedToast'), 'success');
      },
    }),
  );

  const resetMutation = createPollMutation.reset;
  const prevOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;
    resetMutation();
    setQuestion('');
    setOptions(['', '']);
    setAllowMultiple(false);
    const defaultCh = channels.find((ch) => ch.isDefault) ?? channels[0];
    setChannelId(defaultChannelId ?? defaultCh?.id ?? '');
    if (activeThreadId) {
      setPostTarget(initialPostTarget ?? 'thread');
    } else {
      setPostTarget('new_thread');
    }
  }, [open, channels, defaultChannelId, activeThreadId, initialPostTarget, resetMutation]);

  useEffect(() => {
    if (!open || channelId !== '' || channels.length === 0) return;
    const defaultCh = channels.find((ch) => ch.isDefault) ?? channels[0];
    if (defaultChannelId || defaultCh?.id) {
      setChannelId(defaultChannelId ?? defaultCh?.id ?? '');
    }
  }, [open, channelId, channels, defaultChannelId]);

  const validation = validatePollDraft(question, options);
  const canAddOption = options.length < PROJECT_COMMS_POLL_OPTIONS_MAX;
  const canRemoveOption = options.length > PROJECT_COMMS_POLL_OPTIONS_MIN;
  const hasDuplicateError = !validation.ok && validation.reason === 'duplicate_options';

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!validation.ok || createPollMutation.isPending) return;
    const useActiveThread = postTarget === 'thread' && Boolean(activeThreadId);
    createPollMutation.mutate({
      projectId,
      ...(useActiveThread && activeThreadId
        ? { threadId: activeThreadId }
        : channelId
          ? { channelId }
          : {}),
      question: validation.cleanQuestion,
      options: validation.cleanOptions.map((label) => ({ label })),
      allowMultiple,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
        closeLabel={tc('close')}
        data-testid="comms-new-poll-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('comms.pollDialogTitle')}</DialogTitle>
          <DialogDescription>{t('comms.pollDialogDesc')}</DialogDescription>
        </DialogHeader>

        <form className="space-y-3" onSubmit={handleSubmit}>
          {activeThreadId && activeThreadTitle && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">{t('comms.pollTargetLabel')}</span>
              <div
                role="group"
                aria-label={t('comms.pollTargetLabel')}
                className="flex flex-col gap-1.5"
              >
                <button
                  type="button"
                  aria-pressed={postTarget === 'thread'}
                  onClick={() => setPostTarget('thread')}
                  data-testid="comms-poll-target-thread"
                  className={cn(
                    'flex min-h-11 items-center rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                    postTarget === 'thread'
                      ? 'border-primary/40 bg-primary/15 font-medium text-primary'
                      : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground',
                  )}
                >
                  <span className="truncate">
                    {t('comms.pollTargetActiveThread', { title: activeThreadTitle })}
                  </span>
                </button>
                <button
                  type="button"
                  aria-pressed={postTarget === 'new_thread'}
                  onClick={() => setPostTarget('new_thread')}
                  data-testid="comms-poll-target-new-thread"
                  className={cn(
                    'flex min-h-11 items-center rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                    postTarget === 'new_thread'
                      ? 'border-primary/40 bg-primary/15 font-medium text-primary'
                      : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground',
                  )}
                >
                  <span>{t('comms.pollTargetNewThread')}</span>
                </button>
              </div>
            </div>
          )}

          {postTarget === 'new_thread' &&
            (channels.length > 0 ? (
              <div className="space-y-1.5">
                <Label htmlFor="comms-poll-channel">{t('comms.threadChannelLabel')}</Label>
                <NativeSelect
                  id="comms-poll-channel"
                  value={channelId}
                  onChange={(e) => setChannelId(e.target.value)}
                  className="w-full max-md:[&>select]:min-h-11"
                >
                  {channels.map((ch) => (
                    <NativeSelectOption key={ch.id} value={ch.id}>
                      #{ch.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            ) : (
              <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                {t('comms.pollDefaultChannelNotice', {
                  slug: PROJECT_COMMS_DEFAULT_CHANNEL_SLUG,
                  name: PROJECT_COMMS_DEFAULT_CHANNEL_NAME,
                })}
              </p>
            ))}

          <div className="space-y-1.5">
            <Label htmlFor="comms-poll-question">{t('comms.pollQuestionLabel')}</Label>
            <Input
              id="comms-poll-question"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              maxLength={PROJECT_COMMS_POLL_QUESTION_MAX}
              placeholder={t('comms.pollQuestionPlaceholder')}
              required
              data-testid="comms-poll-question-input"
              className="max-md:min-h-11"
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">
                {t('comms.pollOptionsHeading', {
                  count: String(options.length),
                  max: String(PROJECT_COMMS_POLL_OPTIONS_MAX),
                })}
              </span>
              {canAddOption && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setOptions((prev) => [...prev, ''])}
                  data-testid="comms-poll-add-option"
                  className="min-h-11 gap-1 px-2 text-xs md:min-h-7"
                >
                  <ProjectIcon name="plus" className="size-3.5" />
                  <span>{t('comms.pollAddOption')}</span>
                </Button>
              )}
            </div>

            <div className="space-y-2">
              {options.map((optionValue, idx) => {
                const inputId = `comms-poll-option-${idx}`;
                return (
                  <div key={`poll-opt-row-${idx}`} className="flex items-center gap-1.5">
                    <Label htmlFor={inputId} className="sr-only">
                      {t('comms.pollOptionLabel', { index: String(idx + 1) })}
                    </Label>
                    <Input
                      id={inputId}
                      value={optionValue}
                      onChange={(e) => {
                        const next = e.target.value;
                        setOptions((prev) => prev.map((item, i) => (i === idx ? next : item)));
                      }}
                      maxLength={PROJECT_COMMS_POLL_OPTION_LABEL_MAX}
                      placeholder={t('comms.pollOptionPlaceholder', { index: String(idx + 1) })}
                      aria-invalid={hasDuplicateError}
                      data-testid={`comms-poll-option-input-${idx}`}
                      className="flex-1 max-md:min-h-11"
                    />
                    {canRemoveOption && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={t('comms.pollRemoveOption', { index: String(idx + 1) })}
                        onClick={() => setOptions((prev) => prev.filter((_, i) => i !== idx))}
                        data-testid={`comms-poll-remove-option-${idx}`}
                        className="min-h-11 min-w-11 shrink-0 px-2 text-muted-foreground hover:text-destructive md:size-8 md:min-h-0 md:min-w-0"
                      >
                        <ProjectIcon name="remove" className="size-3.5" />
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>

            {hasDuplicateError && (
              <p role="alert" className="text-xs text-destructive" data-testid="comms-poll-duplicate-error">
                {t('comms.pollDuplicateError')}
              </p>
            )}
          </div>

          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground md:min-h-8">
            <Checkbox
              checked={allowMultiple}
              onCheckedChange={(checked) => setAllowMultiple(checked === true)}
              data-testid="comms-poll-allow-multiple"
            />
            <span>{t('comms.pollAllowMultipleLabel')}</span>
          </label>

          {createPollMutation.error && <ErrorText>{errorMessage(createPollMutation.error)}</ErrorText>}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              className="max-md:min-h-11"
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              loading={createPollMutation.isPending}
              disabled={!validation.ok}
              data-testid="comms-poll-submit"
              className="max-md:min-h-11"
            >
              {t('comms.pollSubmit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
