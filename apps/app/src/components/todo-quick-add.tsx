// SPDX-License-Identifier: AGPL-3.0-only
// Reusable Quick Add input with live dismissible natural-language preview chips and
// global Alt+Q Quick Capture modal (#3556, #3558). Zero AI calls; parses 100% deterministically offline.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import { TODO_TITLE_MAX, type TodoCreateInput } from '@ludy/kernel-contract';
import { parseTodoQuickAdd, type TodoQuickAddToken } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { CalendarIcon } from '@ludy/ui/components/calendar-icon';
import { ClockIcon } from '@ludy/ui/components/clock-icon';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { RepeatIcon } from '@ludy/ui/components/repeat-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { client, clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import {
  buildTodoCreatePayload,
  formatQuickAddRecurrenceLabel,
  matchQuickAddList,
  shiftDismissedTokens,
  type TodoQuickAddListOption,
} from '../lib/quick-add.ts';
import { toast } from '../lib/toast.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import {
  applyOptimisticTodoCreate,
  buildOptimisticTodoFromCreate,
  enqueueTodoTx,
  makeOptimisticTodoId,
  reconcileOptimisticTodoId,
  rollbackTodoTx,
  settleTodoTx,
  updateTodoTx,
} from '../lib/my-work-optimistic.ts';
import { ErrorText } from './ui.tsx';

const refreshTodos = () => void queryClient.invalidateQueries({ queryKey: orpc.notes.todos.key() });

// Serialize rapid consecutive Quick Add create RPCs per QueryClient epoch and org so server-side sort_key
// assignment (lockTodoSortOrder -> placeBetween(-1, 0)) always lands in the exact optimistic submission order (#11373).
const todoCreateRpcChains = new WeakMap<object, Map<string, { epoch: number; tail: Promise<unknown> }>>();

async function runSerializedTodoCreateRpc<T>(
  qc: object,
  orgKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const epoch = getCacheEpoch(qc as typeof queryClient);
  let byOrg = todoCreateRpcChains.get(qc);
  if (!byOrg) {
    byOrg = new Map();
    todoCreateRpcChains.set(qc, byOrg);
  }
  const existing = byOrg.get(orgKey);
  const prev = existing && existing.epoch === epoch ? existing.tail.catch(() => undefined) : Promise.resolve();
  const next = prev.then(fn);
  byOrg.set(orgKey, { epoch, tail: next });
  try {
    return await next;
  } finally {
    const current = byOrg.get(orgKey);
    if (current?.tail === next) {
      byOrg.delete(orgKey);
      if (byOrg.size === 0) todoCreateRpcChains.delete(qc);
    }
  }
}

function localIsoDay(now: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function addIsoDay(day: string, offset: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10);
}

function listTokenLabel(raw: string): string {
  const body = raw.slice(1);
  if (body.startsWith('"') && body.endsWith('"') && body.length >= 2) return body.slice(1, -1).trim();
  return body;
}

function priorityVariant(level: 1 | 2 | 3 | 4 | null): 'destructive' | 'warning' | 'brand' | 'secondary' {
  switch (level) {
    case 1:
      return 'destructive';
    case 2:
      return 'warning';
    case 3:
      return 'brand';
    default:
      return 'secondary';
  }
}

export interface TodoQuickAddBarProps {
  inputRef?: RefObject<HTMLInputElement | null> | undefined;
  ariaLabel?: string | undefined;
  placeholder?: string | undefined;
  lists?: readonly TodoQuickAddListOption[] | undefined;
  listId?: string | null | undefined;
  sectionId?: string | null | undefined;
  defaultDueOn?: string | null | undefined;
  testIdPrefix?: string | undefined;
  autoFocus?: boolean | undefined;
  blurOnEscape?: boolean | undefined;
  showInlineSubmit?: boolean | undefined;
  showHint?: boolean | undefined;
  initialValue?: string | undefined;
  nowOverride?: Date | undefined;
  timeZoneOverride?: string | undefined;
  onCreated?: ((title: string, meta: { cleared: boolean }) => void) | undefined;
  renderFooter?: ((state: { isPending: boolean; canSubmit: boolean; formId: string }) => ReactNode) | undefined;
}

export function TodoQuickAddBar({
  inputRef,
  ariaLabel,
  placeholder,
  lists,
  listId = null,
  sectionId = null,
  defaultDueOn = null,
  testIdPrefix,
  autoFocus = false,
  blurOnEscape = true,
  showInlineSubmit = true,
  showHint = true,
  initialValue = '',
  nowOverride,
  timeZoneOverride,
  onCreated,
  renderFooter,
}: TodoQuickAddBarProps) {
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  const f = useFormat();
  const formId = useId();
  const fallbackRef = useRef<HTMLInputElement>(null);
  const resolvedRef = inputRef ?? fallbackRef;

  const [value, setValue] = useState(initialValue);
  const valueRef = useRef(initialValue);
  valueRef.current = value;
  const draftVersionRef = useRef(0);
  const pendingCreateIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const [dismissed, setDismissed] = useState<TodoQuickAddToken[]>([]);
  const [emptyWarning, setEmptyWarning] = useState(false);
  const [focused, setFocused] = useState(autoFocus);
  const [anchorNow, setAnchorNow] = useState<Date>(() => nowOverride ?? new Date());
  const hintId = `${formId}-hint`;

  const timeZone = timeZoneOverride ?? browserTimeZone();
  const currentNow = nowOverride ?? anchorNow;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!autoFocus) return;
    const frame = requestAnimationFrame(() => resolvedRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [autoFocus, resolvedRef]);

  const parsed = useMemo(
    () => parseTodoQuickAdd(value, { now: currentNow, timeZone, dismissedTokens: dismissed }),
    [value, currentNow, timeZone, dismissed],
  );

  const payloadPreview = useMemo(
    () =>
      buildTodoCreatePayload(value, parsed, {
        now: currentNow,
        lists,
        defaultListId: listId,
        defaultSectionId: sectionId,
        defaultDueOn,
      }),
    [value, parsed, currentNow, lists, listId, sectionId, defaultDueOn],
  );

  const todoCacheKeys = useMemo(
    () => ({
      myWorkKey: orpc.notes.todos.myWork.key(),
      listKey: orpc.notes.todos.list.key(),
    }),
    [],
  );

  const create = useMutation({
    mutationFn: async (v: {
      payload: TodoCreateInput;
      sentValue: string;
      rawInput: string;
      dismissedSnapshot: TodoQuickAddToken[];
      draftVersion: number;
      optimisticId: string;
      originOrg: string | null;
    }) => {
      const orgKey = v.originOrg ?? '';
      const targetClient = v.originOrg ? clientForOrg(v.originOrg) : client;
      return runSerializedTodoCreateRpc(queryClient, orgKey, () => targetClient.notes.todos.create(v.payload));
    },
    onMutate: async (v) => {
      pendingCreateIdsRef.current.add(v.optimisticId);
      const originEpoch = getCacheEpoch(queryClient);
      const originSharedOrg = v.originOrg ?? getCurrentOrg();
      let cleared = false;
      let clearedDraftVersion = v.draftVersion;
      if (mountedRef.current) {
        const matchesCurrent =
          valueRef.current.trim() === v.sentValue && draftVersionRef.current === v.draftVersion;
        if (matchesCurrent) {
          draftVersionRef.current += 1;
          clearedDraftVersion = draftVersionRef.current;
          valueRef.current = '';
          setValue('');
          setDismissed([]);
          if (!nowOverride) setAnchorNow(new Date());
          cleared = true;
        }
        setEmptyWarning(false);
      }

      const tempTodo = buildOptimisticTodoFromCreate(v.payload, v.optimisticId, timeZone, new Date());
      const handle = await enqueueTodoTx(queryClient, todoCacheKeys, {
        apply: () => applyOptimisticTodoCreate(queryClient, todoCacheKeys, tempTodo),
      });

      return {
        originEpoch,
        originSharedOrg,
        handle,
        cleared,
        clearedDraftVersion,
        rawInput: v.rawInput,
        dismissedSnapshot: v.dismissedSnapshot,
        optimisticId: v.optimisticId,
      };
    },
    // Swap temporary optimistic id with server id and notify host callback (e.g. closing Quick Capture only if draft stayed untouched).
    onSuccess: (created, sent, ctx) => {
      pendingCreateIdsRef.current.delete(sent.optimisticId);
      updateTodoTx(queryClient, ctx?.handle, () =>
        reconcileOptimisticTodoId(
          queryClient,
          todoCacheKeys,
          sent.optimisticId,
          created.todoId,
          created.revision,
          ctx?.originEpoch,
        ),
      );
      if (!mountedRef.current) return;
      const stillEmptySinceClear =
        Boolean(ctx?.cleared) &&
        pendingCreateIdsRef.current.size === 0 &&
        valueRef.current.trim() === '' &&
        draftVersionRef.current === ctx?.clearedDraftVersion;
      onCreated?.(sent.payload.title, { cleared: stillEmptySinceClear });
    },
    onError: (err, sent, ctx) => {
      pendingCreateIdsRef.current.delete(sent.optimisticId);
      rollbackTodoTx(queryClient, ctx?.handle);
      if (ctx) {
        if (getCacheEpoch(queryClient) !== ctx.originEpoch) return;
        const sharedOrg = getCurrentOrg();
        if (sharedOrg !== null && ctx.originSharedOrg !== null && sharedOrg !== ctx.originSharedOrg) return;
      }
      const restoreFailedDraft = () => {
        if (!mountedRef.current || !ctx) return;
        if (getCacheEpoch(queryClient) !== ctx.originEpoch) return;
        const sharedOrg = getCurrentOrg();
        if (sharedOrg !== null && ctx.originSharedOrg !== null && sharedOrg !== ctx.originSharedOrg) return;
        draftVersionRef.current += 1;
        valueRef.current = ctx.rawInput;
        setValue(ctx.rawInput);
        setDismissed(ctx.dismissedSnapshot);
      };
      if (mountedRef.current && ctx && valueRef.current === '') {
        restoreFailedDraft();
        toast(errorMessage(err), 'error');
        return;
      }
      if (mountedRef.current && ctx) {
        toast(errorMessage(err), 'error', {
          action: { label: common('restoreDraft'), run: restoreFailedDraft },
        });
        return;
      }
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, sent, ctx) => {
      pendingCreateIdsRef.current.delete(sent.optimisticId);
      settleTodoTx(queryClient, ctx?.handle, refreshTodos);
    },
  });

  const handleChange = (next: string) => {
    if (next !== value) {
      draftVersionRef.current += 1;
      if (!nowOverride) setAnchorNow(new Date());
    }
    setDismissed((prev) => shiftDismissedTokens(value, next, prev));
    valueRef.current = next;
    setValue(next);
    setEmptyWarning(false);
    if (create.error) create.reset();
  };

  const handleDismiss = (token: TodoQuickAddToken) => {
    draftVersionRef.current += 1;
    if (!nowOverride) setAnchorNow(new Date());
    setDismissed((prev) => [...prev, token]);
    setValue((current) => {
      if (current.slice(token.start, token.end) === token.raw) return current;
      return current ? `${current} ${token.raw}` : token.raw;
    });
    setEmptyWarning(false);
    resolvedRef.current?.focus();
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const submitNow = nowOverride ?? new Date();
    // Submit the exact parsed chips the user previewed (only anchor `reminder` past-check against `submitNow`).
    const payload = buildTodoCreatePayload(value, parsed, {
      now: submitNow,
      lists,
      defaultListId: listId,
      defaultSectionId: sectionId,
      defaultDueOn,
    });
    if (!payload) {
      if (value.trim() !== '') setEmptyWarning(true);
      return;
    }
    if (!renderFooter || !create.isPending) {
      create.mutate({
        payload,
        sentValue: value.trim(),
        rawInput: value,
        dismissedSnapshot: [...dismissed],
        draftVersion: draftVersionRef.current,
        optimisticId: makeOptimisticTodoId(),
        originOrg: getCurrentOrg(),
      });
    }
  };

  const todayDay = useMemo(() => localIsoDay(currentNow, timeZone), [currentNow, timeZone]);
  const tomorrowDay = useMemo(() => addIsoDay(todayDay, 1), [todayDay]);

  const hasSeparateDateChip = useMemo(
    () => parsed.tokens.some((tok) => tok.kind === 'date'),
    [parsed.tokens],
  );

  const hasSeparateTimeChip = useMemo(
    () => parsed.tokens.some((tok) => tok.kind === 'time'),
    [parsed.tokens],
  );

  const formatDueDateLabel = (dueOn: string): string => {
    const formatted = f.date(dueOn);
    if (dueOn === todayDay) return t('quickAddDateToday', { date: formatted });
    if (dueOn === tomorrowDay) return t('quickAddDateTomorrow', { date: formatted });
    return formatted;
  };

  const dateChipText = (dueOn: string | null): string => {
    if (dueOn === null) return '';
    const label = formatDueDateLabel(dueOn);
    if (parsed.dueTime !== null && !hasSeparateTimeChip) {
      return `${label} · ${parsed.dueTime}`;
    }
    return label;
  };

  const chipForToken = (tok: TodoQuickAddToken): {
    label: string;
    variant: 'brand' | 'destructive' | 'warning' | 'secondary' | 'outline';
    icon?: ReactNode;
  } | null => {
    switch (tok.kind) {
      case 'date': {
        if (parsed.dueOn === null) return null;
        return {
          label: dateChipText(parsed.dueOn),
          variant: 'brand',
          icon: <CalendarIcon className="size-3 shrink-0" />,
        };
      }
      case 'time': {
        if (parsed.dueTime === null) return null;
        const label =
          !hasSeparateDateChip && parsed.dueOn !== null
            ? `${formatDueDateLabel(parsed.dueOn)} · ${parsed.dueTime}`
            : parsed.dueTime;
        return {
          label,
          variant: 'brand',
          icon: <ClockIcon className="size-3 shrink-0" />,
        };
      }
      case 'recurrence': {
        if (parsed.recurrence === null) return null;
        return {
          label: formatQuickAddRecurrenceLabel(parsed.recurrence, t),
          variant: 'secondary',
          icon: <RepeatIcon className="size-3 shrink-0" />,
        };
      }
      case 'priority': {
        const level = Number(tok.raw.slice(2)) as 1 | 2 | 3 | 4;
        return {
          label: t('quickAddPriority', { level: String(level) }),
          variant: priorityVariant(level),
        };
      }
      case 'tag': {
        const tag = tok.raw.slice(1).normalize('NFC').toLowerCase();
        return {
          label: t('quickAddTag', { tag }),
          variant: 'outline',
        };
      }
      case 'list': {
        const matched = matchQuickAddList(listTokenLabel(tok.raw), lists);
        return {
          label: t('quickAddList', { name: matched ? matched.name : listTokenLabel(tok.raw) }),
          variant: 'secondary',
          icon: <ProjectIcon name="list" className="size-3 shrink-0" />,
        };
      }
    }
  };

  const chips = parsed.tokens
    .map((tok) => {
      const view = chipForToken(tok);
      return view ? { tok, ...view } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const labelText = ariaLabel ?? t('quickAdd');
  const placeholderText = placeholder ?? t('quickAdd');
  const canSubmit = payloadPreview !== null;
  const tid = (base: string) => (testIdPrefix ? `${testIdPrefix}-${base}` : base);

  return (
    <form id={formId} onSubmit={submit} className="space-y-2">
      <div className="relative">
        <div className="flex items-center gap-2">
          <Input
            ref={resolvedRef}
            aria-label={labelText}
            aria-describedby={showHint ? hintId : undefined}
            placeholder={placeholderText}
            maxLength={TODO_TITLE_MAX}
            enterKeyHint="done"
            value={value}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onChange={(e) => handleChange(e.target.value)}
            onKeyDown={(e) => {
              if (blurOnEscape && e.key === 'Escape') e.currentTarget.blur();
            }}
            className="min-w-0 flex-1"
            data-testid={tid('todo-quick-add-input')}
          />
          {showInlineSubmit && (
            <Button
              type="submit"
              variant="outline"
              loading={Boolean(renderFooter) && create.isPending}
              disabled={!value.trim() || (Boolean(renderFooter) && create.isPending)}
              aria-label={t('quickAddButtonAria')}
              data-testid={tid('todo-quick-add-submit')}
            >
              {t('quickAddButton')}
            </Button>
          )}
        </div>

        {showHint && !renderFooter && (
          <p
            id={hintId}
            className={cn(
              'text-xs',
              chips.length === 0 && !emptyWarning && focused
                ? 'pointer-events-none absolute top-full left-0 z-20 mt-1 max-w-full rounded-md border border-border bg-popover px-2.5 py-1 text-popover-foreground shadow-sm'
                : 'sr-only text-subtle-foreground',
            )}
            data-testid={tid('quick-add-hint')}
          >
            {t('quickAddHint')}
          </p>
        )}
      </div>

      {chips.length > 0 && (
        <ul
          className="flex flex-wrap items-center gap-1.5"
          aria-label={t('quickAddChipsLabel')}
          data-testid={tid('quick-add-chips')}
        >
          {chips.map(({ tok, label, variant, icon }) => (
            <li key={`${tok.kind}:${tok.start}:${tok.end}`} className="max-w-full">
              <Badge
                variant={variant}
                className="h-auto min-h-6 max-w-full gap-1 py-0 pr-0.5 pl-2"
                data-testid={tid(`quick-add-chip-${tok.kind}`)}
              >
                {icon}
                <span className="truncate">{label}</span>
                <button
                  type="button"
                  onClick={() => handleDismiss(tok)}
                  aria-label={t('quickAddDismiss', { label })}
                  data-testid={tid(`quick-add-dismiss-${tok.kind}`)}
                  className="ml-0.5 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full hover:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none md:size-6 md:min-h-0 md:min-w-0"
                >
                  <ProjectIcon name="remove" className="size-3.5" />
                </button>
              </Badge>
            </li>
          ))}
        </ul>
      )}

      {chips.length > 0 && payloadPreview !== null && payloadPreview.title !== value.trim() && (
        <p className="truncate text-xs text-subtle-foreground" data-testid={tid('quick-add-preview')}>
          {t('quickAddPreviewTitle', { title: payloadPreview.title })}
        </p>
      )}

      {showHint && renderFooter && (
        <p
          id={hintId}
          className={cn(
            'text-xs text-subtle-foreground',
            chips.length > 0 && 'sr-only',
          )}
          data-testid={tid('quick-add-hint')}
        >
          {t('quickAddHint')}
        </p>
      )}

      {emptyWarning && (
        <p role="alert" className="text-xs text-destructive" data-testid={tid('quick-add-empty-warning')}>
          {t('quickAddNeedTitle')}
        </p>
      )}

      {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}

      {renderFooter?.({ isPending: create.isPending, canSubmit, formId })}
    </form>
  );
}

/** Lightweight global Quick Capture modal triggered via Alt+Q (or the shell/palette button). */
export function QuickCaptureDialog({
  slug,
  open,
  onOpenChange,
}: {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const listsQuery = useQuery({
    ...orpc.notes.todos.lists.list.queryOptions({ input: {} }),
    enabled: open,
  });

  const onMyWork = pathname.toLowerCase().endsWith('/my-work');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={common('close')} className="sm:max-w-lg" data-testid="quick-capture-dialog">
        <DialogHeader>
          <DialogTitle>{t('quickCaptureTitle')}</DialogTitle>
          <DialogDescription>{t('quickCaptureDescription')}</DialogDescription>
        </DialogHeader>
        {open && (
          <TodoQuickAddBar
            autoFocus
            blurOnEscape={false}
            showInlineSubmit={false}
            showHint
            lists={listsQuery.data?.lists}
            onCreated={(createdTitle, meta) => {
              if (meta.cleared) onOpenChange(false);
              if (onMyWork) {
                toast(t('quickCaptureCreated', { title: createdTitle }), 'success');
              } else {
                toast(t('quickCaptureCreated', { title: createdTitle }), 'success', {
                  action: {
                    label: t('quickCaptureOpen'),
                    run: () => void navigate({ to: '/$slug/my-work', params: { slug } }),
                  },
                });
              }
            }}
            renderFooter={({ isPending, canSubmit }) => (
              <DialogFooter className="pt-2">
                <DialogClose render={<Button type="button" variant="outline" />}>{common('cancel')}</DialogClose>
                <Button type="submit" loading={isPending} disabled={!canSubmit || isPending} data-testid="quick-capture-save">
                  {t('quickCaptureSave')}
                </Button>
              </DialogFooter>
            )}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
