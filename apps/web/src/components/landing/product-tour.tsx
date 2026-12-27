// SPDX-License-Identifier: AGPL-3.0-only
'use client';

import {
  Check,
  Command,
  FileCode2,
  FileUp,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  X,
  type LucideIcon,
} from 'lucide-react';
import { type KeyboardEvent, useRef, useState } from 'react';
import type { Dictionary } from '../../content/vi';
import { Chip, Kbd, Section, SectionHead, toneOf } from './ui';

export type TourStepKey = Dictionary['tour']['steps'][number]['key'];

export interface TourState {
  activeStep: TourStepKey;
  approved: boolean;
  altAccount: boolean;
  paletteOpen: boolean;
}

export type TourAction =
  | { type: 'select'; step: TourStepKey }
  | { type: 'step'; delta: 1 | -1 }
  | { type: 'toggle-account' }
  | { type: 'approve-key' }
  | { type: 'approve-confirm' }
  | { type: 'reset-demo' }
  | { type: 'toggle-palette' }
  | { type: 'close-palette' }
  | { type: 'palette-command'; id: TourStepKey };

const STEP_ORDER: readonly TourStepKey[] = ['receive', 'draft', 'approve'];

const STEP_ICONS: Record<TourStepKey, LucideIcon> = {
  receive: FileUp,
  draft: Sparkles,
  approve: ShieldCheck,
};

export function nextTourStep(current: TourStepKey, delta: 1 | -1): TourStepKey {
  const index = STEP_ORDER.indexOf(current);
  const next = (index + delta + STEP_ORDER.length) % STEP_ORDER.length;
  return STEP_ORDER[next] ?? 'receive';
}

// Pure state machine for the interactive tour: enforces Ludy's real guardrails
// (posted entries cannot be edited via E or silently un-posted via A; A opens the 2FA screen before posting).
export function reduceTourState(state: TourState, action: TourAction): TourState {
  switch (action.type) {
    case 'select':
      return { ...state, activeStep: action.step, paletteOpen: false };
    case 'step':
      return { ...state, activeStep: nextTourStep(state.activeStep, action.delta), paletteOpen: false };
    case 'toggle-account':
      if (state.approved) {
        return { ...state, activeStep: 'approve', paletteOpen: false };
      }
      return { ...state, activeStep: 'draft', altAccount: !state.altAccount, paletteOpen: false };
    case 'approve-key':
      if (state.activeStep !== 'approve') {
        return { ...state, activeStep: 'approve', paletteOpen: false };
      }
      return { ...state, approved: true, paletteOpen: false };
    case 'approve-confirm':
      return { ...state, activeStep: 'approve', approved: true, paletteOpen: false };
    case 'reset-demo':
      return { ...state, approved: false, paletteOpen: false };
    case 'toggle-palette':
      return { ...state, paletteOpen: !state.paletteOpen };
    case 'close-palette':
      return { ...state, paletteOpen: false };
    case 'palette-command':
      if (action.id === 'receive') {
        return { ...state, activeStep: 'receive', paletteOpen: false };
      }
      if (action.id === 'draft') {
        if (state.approved) {
          return { ...state, activeStep: 'approve', paletteOpen: false };
        }
        return { ...state, activeStep: 'draft', altAccount: !state.altAccount, paletteOpen: false };
      }
      return { ...state, activeStep: 'approve', approved: state.activeStep === 'approve' ? true : state.approved, paletteOpen: false };
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export interface ProductTourProps {
  dict: Dictionary;
  initialStep?: TourStepKey;
  initialApproved?: boolean;
  initialAltAccount?: boolean;
  initialPaletteOpen?: boolean;
}

// Interactive 2-column workflow walkthrough: clickable/keyboard step rail + shortcut pills on the left,
// synchronized zero-CLS mini product UI preview on the right.
export function ProductTour({
  dict,
  initialStep = 'receive',
  initialApproved = false,
  initialAltAccount = false,
  initialPaletteOpen = false,
}: ProductTourProps) {
  const { tour, keys, shell, entry, flow } = dict;
  const p = tour.preview;
  const [state, setState] = useState<TourState>({
    activeStep: initialStep,
    approved: initialApproved,
    altAccount: initialAltAccount,
    paletteOpen: initialPaletteOpen,
  });
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const paletteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const paletteFirstBtnRef = useRef<HTMLButtonElement | null>(null);
  const approveActionRef = useRef<HTMLButtonElement | null>(null);

  const { activeStep, approved, altAccount, paletteOpen } = state;
  const debitAccount = altAccount ? p.accountAlt.code : (entry.lines[0]?.account ?? '152');
  const debitName = altAccount ? p.accountAlt.name : (entry.lines[0]?.name ?? '');
  const debitAmount = entry.lines[0]?.amount ?? '30.400.000';
  const vatLine = entry.lines[1];
  const creditLine = entry.lines[2];
  const otpDigits = flow.approve.code.split('');

  function focusTab(step: TourStepKey) {
    const idx = STEP_ORDER.indexOf(step);
    queueMicrotask(() => {
      tabRefs.current[idx]?.focus();
    });
  }

  function dispatch(action: TourAction, focusTarget?: 'tab' | 'palette-first' | 'palette-trigger' | 'approve-btn') {
    const next = reduceTourState(state, action);
    setState(next);
    if (focusTarget === 'tab') {
      focusTab(next.activeStep);
    } else if (focusTarget === 'palette-first' && next.paletteOpen) {
      queueMicrotask(() => {
        paletteFirstBtnRef.current?.focus();
      });
    } else if (focusTarget === 'palette-trigger' || (focusTarget === 'palette-first' && !next.paletteOpen)) {
      queueMicrotask(() => {
        paletteTriggerRef.current?.focus();
      });
    } else if (focusTarget === 'approve-btn') {
      queueMicrotask(() => {
        approveActionRef.current?.focus();
      });
    }
  }

  function handleShortcut(action: Dictionary['keys']['items'][number]['action']) {
    if (action === 'step') {
      dispatch({ type: 'step', delta: 1 });
      return;
    }
    if (action === 'edit') {
      dispatch({ type: 'toggle-account' });
      return;
    }
    if (action === 'approve') {
      dispatch({ type: 'approve-key' });
      return;
    }
    dispatch({ type: 'toggle-palette' }, 'palette-first');
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const count = tour.steps.length;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (index + 1) % count;
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') nextIndex = (index - 1 + count) % count;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = count - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const target = tour.steps[nextIndex];
    if (!target) return;
    dispatch({ type: 'select', step: target.key }, 'tab');
  }

  function handleSectionKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (isEditableTarget(event.target)) return;
    const key = event.key.toLowerCase();
    if ((event.metaKey || event.ctrlKey) && key === 'k') {
      event.preventDefault();
      dispatch({ type: 'toggle-palette' }, 'palette-first');
      return;
    }
    if (event.key === 'Escape' && paletteOpen) {
      event.preventDefault();
      dispatch({ type: 'close-palette' }, 'palette-trigger');
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.repeat) return;
    if (key === '1') {
      event.preventDefault();
      dispatch({ type: 'select', step: 'receive' }, 'tab');
    } else if (key === '2') {
      event.preventDefault();
      dispatch({ type: 'select', step: 'draft' }, 'tab');
    } else if (key === '3') {
      event.preventDefault();
      dispatch({ type: 'select', step: 'approve' }, 'tab');
    } else if (key === 'j') {
      event.preventDefault();
      dispatch({ type: 'step', delta: 1 }, 'tab');
    } else if (key === 'k') {
      event.preventDefault();
      dispatch({ type: 'step', delta: -1 }, 'tab');
    } else if (key === 'e') {
      event.preventDefault();
      dispatch({ type: 'toggle-account' }, 'tab');
    } else if (key === 'a') {
      event.preventDefault();
      dispatch({ type: 'approve-key' }, 'tab');
    }
  }

  return (
    <Section id="quy-trinh" labelledBy="tour-title">
      <SectionHead id="tour-title" title={tour.title} lead={tour.lead} />

      <div
        onKeyDown={handleSectionKeyDown}
        className="grid gap-6 lg:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)] lg:items-stretch"
      >
        <div className="flex min-w-0 flex-col justify-between gap-4">
          <div
            role="tablist"
            aria-label={tour.tablistLabel}
            aria-orientation="vertical"
            className="flex flex-col gap-2.5"
          >
            {tour.steps.map((step, i) => {
              const Icon = STEP_ICONS[step.key];
              const isSelected = activeStep === step.key;
              return (
                <button
                  key={step.key}
                  ref={(el) => {
                    tabRefs.current[i] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`tour-tab-${step.key}`}
                  aria-selected={isSelected}
                  aria-controls={`tour-panel-${step.key}`}
                  tabIndex={isSelected ? 0 : -1}
                  onClick={() => dispatch({ type: 'select', step: step.key })}
                  onKeyDown={(event) => handleTabKeyDown(event, i)}
                  className={`flex min-h-11 w-full min-w-0 flex-col rounded-xl border p-4 text-left transition-colors motion-reduce:transition-none ${
                    isSelected
                      ? 'border-accent bg-surface shadow-[inset_3px_0_0_var(--accent)]'
                      : 'border-line bg-surface hover:bg-surface-2'
                  }`}
                >
                  <span className="flex w-full items-center justify-between gap-2">
                    <span className="inline-flex min-w-0 items-center gap-2 text-xs font-semibold text-muted">
                      <span
                        className={`num inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${
                          isSelected ? 'bg-accent text-accent-fg' : 'bg-surface-2 text-fg'
                        }`}
                      >
                        {i + 1}
                      </span>
                      <span className={isSelected ? 'text-accent-ink' : 'text-muted'}>{step.label}</span>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1.5">
                      <Chip tone={toneOf(step.tone)}>{step.chip}</Chip>
                      <Icon className="size-4 shrink-0 text-accent-ink" aria-hidden="true" />
                    </span>
                  </span>
                  <span className="mt-2 font-display text-base font-semibold text-fg">{step.title}</span>
                  <span className="mt-1 text-sm text-muted">{step.body}</span>
                </button>
              );
            })}
          </div>

          <div
            role="group"
            aria-label={tour.shortcutsLabel}
            className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4"
          >
            {keys.items.map((item) => {
              const isActive =
                (item.action === 'palette' && paletteOpen) ||
                (item.action === 'edit' && activeStep === 'draft' && altAccount) ||
                (item.action === 'approve' && activeStep === 'approve' && approved);
              return (
                <button
                  key={item.action}
                  ref={item.action === 'palette' ? paletteTriggerRef : undefined}
                  type="button"
                  onClick={() => handleShortcut(item.action)}
                  aria-pressed={item.action === 'step' ? undefined : isActive}
                  aria-controls={item.action === 'palette' ? 'tour-palette' : undefined}
                  aria-expanded={item.action === 'palette' ? paletteOpen : undefined}
                  className={`flex min-h-11 min-w-0 items-center justify-center gap-2 rounded-lg border px-2.5 py-2 text-xs font-medium transition-colors motion-reduce:transition-none ${
                    isActive
                      ? 'border-accent bg-accent-soft text-accent-ink'
                      : 'border-line bg-surface text-fg hover:bg-surface-2'
                  }`}
                >
                  <span className="inline-flex shrink-0 items-center gap-0.5">
                    {item.keys.map((k) => (
                      <Kbd key={k} small>
                        {k}
                      </Kbd>
                    ))}
                  </span>
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="relative flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-surface">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-2 px-4 py-2.5 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex shrink-0 items-center gap-1" aria-hidden="true">
                <span className="size-2 rounded-full bg-line-strong" />
                <span className="size-2 rounded-full bg-line-strong" />
                <span className="size-2 rounded-full bg-line-strong" />
              </span>
              <span className="truncate font-semibold text-fg">{shell.org}</span>
              <span className="hidden truncate text-muted sm:inline">{p.windowTitle}</span>
            </div>
            <span className="shrink-0 font-medium text-muted">{tour.sample}</span>
          </div>

          <div className="relative grid flex-1 p-4 sm:p-5">
            {/* Step 1: Receive incoming PDF/XML invoice */}
            <div
              id="tour-panel-receive"
              role="tabpanel"
              aria-labelledby="tour-tab-receive"
              aria-hidden={activeStep !== 'receive' || paletteOpen}
              className={`col-start-1 row-start-1 flex min-w-0 flex-col justify-between gap-4 ${
                activeStep === 'receive' && !paletteOpen ? 'visible' : 'invisible pointer-events-none'
              }`}
            >
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-muted">{p.queueLabel}</span>
                  <Chip tone="neutral">{p.queueCount}</Chip>
                </div>

                <div className="rounded-lg border border-accent bg-bg p-3.5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent-ink">
                        <FileCode2 className="size-4" aria-hidden="true" />
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-fg">{p.fileName}</p>
                        <p className="truncate text-xs text-muted">{p.fileMeta}</p>
                      </div>
                    </div>
                    <Chip tone="accent">{p.receiveBadge}</Chip>
                  </div>

                  <div className="mt-3 grid gap-2 border-t border-line pt-3 text-xs sm:grid-cols-2">
                    <div className="min-w-0 rounded-md border border-line bg-surface px-3 py-2">
                      <span className="block text-muted">{p.invoiceNo}</span>
                      <span className="mt-0.5 block truncate font-semibold text-fg">{p.vendor}</span>
                    </div>
                    <div className="min-w-0 rounded-md border border-line bg-surface px-3 py-2">
                      <span className="block text-muted">{flow.invoice.totalLabel}</span>
                      <span className="num mt-0.5 block font-mono text-sm font-semibold text-fg">{p.totalAmount}</span>
                    </div>
                  </div>
                </div>

                <ul className="flex flex-col gap-1.5 text-xs">
                  {shell.rows.slice(1, 3).map((row) => (
                    <li
                      key={row.party}
                      className="flex items-center justify-between gap-2 rounded-md border border-line bg-bg px-3 py-2"
                    >
                      <span className="min-w-0 truncate font-medium text-fg">{row.party}</span>
                      <span className="num shrink-0 font-mono text-muted">{row.amount}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-line pt-3 text-xs text-muted">
                <span>{tour.steps[0]?.chip}</span>
                <button
                  type="button"
                  disabled={activeStep !== 'receive' || paletteOpen}
                  tabIndex={activeStep === 'receive' && !paletteOpen ? 0 : -1}
                  onClick={() => dispatch({ type: 'select', step: 'draft' }, 'tab')}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-line-strong/70 bg-surface px-3 py-1.5 text-xs font-semibold text-fg hover:bg-surface-2"
                >
                  <span>{tour.steps[1]?.label}</span>
                  <Kbd small>J</Kbd>
                </button>
              </div>
            </div>

            {/* Step 2: Deterministic checks + AI journal draft */}
            <div
              id="tour-panel-draft"
              role="tabpanel"
              aria-labelledby="tour-tab-draft"
              aria-hidden={activeStep !== 'draft' || paletteOpen}
              className={`col-start-1 row-start-1 flex min-w-0 flex-col justify-between gap-4 ${
                activeStep === 'draft' && !paletteOpen ? 'visible' : 'invisible pointer-events-none'
              }`}
            >
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent-ink">
                    <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
                    {p.checksTitle}
                  </span>
                  <Chip tone="ok">{p.checksBadge}</Chip>
                </div>

                <ul className="flex flex-wrap gap-1.5">
                  {p.checks.map((label) => (
                    <li
                      key={label}
                      className="inline-flex items-center gap-1 rounded-full border border-ok/30 bg-ok-soft px-2.5 py-1 text-xs font-medium text-ok"
                    >
                      <Check className="size-3 shrink-0" strokeWidth={2.5} aria-hidden="true" />
                      <span>{label}</span>
                    </li>
                  ))}
                </ul>

                <div className="rounded-lg border border-dashed border-accent bg-bg p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-fg">{p.entryTitle}</span>
                    <Chip tone="ok">{p.balanced}</Chip>
                  </div>
                  <div className="mt-2.5 divide-y divide-line rounded-md border border-line bg-surface text-xs">
                    <div className="flex items-center justify-between gap-2 px-3 py-2">
                      <span className="min-w-0 truncate">
                        <span className="font-semibold text-accent-ink">
                          {entry.debit} <span className="font-mono font-medium">{debitAccount}</span>
                        </span>{' '}
                        <span className="text-muted">{debitName}</span>
                      </span>
                      <span className="num shrink-0 font-mono font-medium text-fg">{debitAmount}</span>
                    </div>
                    {vatLine ? (
                      <div className="flex items-center justify-between gap-2 px-3 py-2">
                        <span className="min-w-0 truncate">
                          <span className="font-semibold text-accent-ink">
                            {entry.debit} <span className="font-mono font-medium">{vatLine.account}</span>
                          </span>{' '}
                          <span className="text-muted">{vatLine.name}</span>
                        </span>
                        <span className="num shrink-0 font-mono font-medium text-fg">{vatLine.amount}</span>
                      </div>
                    ) : null}
                    {creditLine ? (
                      <div className="flex items-center justify-between gap-2 px-3 py-2">
                        <span className="min-w-0 truncate">
                          <span className="font-semibold text-ok">
                            {entry.credit} <span className="font-mono font-medium">{creditLine.account}</span>
                          </span>{' '}
                          <span className="text-muted">{creditLine.name}</span>
                        </span>
                        <span className="num shrink-0 font-mono font-medium text-fg">{creditLine.amount}</span>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
                <button
                  type="button"
                  disabled={activeStep !== 'draft' || paletteOpen || approved}
                  tabIndex={activeStep === 'draft' && !paletteOpen && !approved ? 0 : -1}
                  onClick={() => dispatch({ type: 'toggle-account' })}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-line-strong/70 bg-surface px-3 py-1.5 text-xs font-medium text-fg hover:bg-surface-2 disabled:bg-surface-2 disabled:text-muted"
                >
                  <span>{p.switchAccount}</span>
                </button>
                <button
                  type="button"
                  disabled={activeStep !== 'draft' || paletteOpen}
                  tabIndex={activeStep === 'draft' && !paletteOpen ? 0 : -1}
                  onClick={() => dispatch({ type: 'select', step: 'approve' }, 'tab')}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-md bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent/90"
                >
                  <span>{tour.steps[2]?.label}</span>
                  <Kbd small>A</Kbd>
                </button>
              </div>
            </div>

            {/* Step 3: 1-click / A-key 2FA approval posting cleanly to the ledger */}
            <div
              id="tour-panel-approve"
              role="tabpanel"
              aria-labelledby="tour-tab-approve"
              aria-hidden={activeStep !== 'approve' || paletteOpen}
              className={`col-start-1 row-start-1 flex min-w-0 flex-col justify-between gap-4 ${
                activeStep === 'approve' && !paletteOpen ? 'visible' : 'invisible pointer-events-none'
              }`}
            >
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-fg">
                    <ShieldCheck className="size-4 shrink-0 text-ok" aria-hidden="true" />
                    {p.approveHeading}
                  </span>
                  <Chip tone={approved ? 'ok' : 'warn'}>{approved ? shell.approved : shell.waiting}</Chip>
                </div>

                <div
                  className={`rounded-lg border p-4 transition-colors motion-reduce:transition-none ${
                    approved ? 'border-ok bg-ok-soft' : 'border-line bg-bg'
                  }`}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-sm font-semibold text-fg">
                      {p.invoiceNo} · {p.vendor}
                    </span>
                    <span className="num font-mono text-sm font-semibold text-fg">{p.totalAmount}</span>
                  </div>

                  {approved ? (
                    <div className="mt-3 flex items-start gap-2.5 rounded-md border border-ok/30 bg-surface p-3">
                      <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-ok-soft text-ok">
                        <Check className="size-3.5" strokeWidth={3} aria-hidden="true" />
                      </span>
                      <div className="min-w-0 text-xs">
                        <p className="font-semibold text-ok">{p.approvedTitle}</p>
                        <p className="mt-0.5 text-muted">
                          {p.approvedMeta.replace('152', debitAccount)}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-3">
                      <p className="text-xs text-muted">{p.otpLabel}</p>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        <span className="sr-only">{flow.approve.code}</span>
                        {otpDigits.map((digit, idx) => (
                          <span
                            key={`${digit}-${idx}`}
                            aria-hidden="true"
                            className="num inline-flex size-9 items-center justify-center rounded-md border border-line-strong/60 bg-surface font-mono text-sm font-semibold text-fg"
                          >
                            {digit}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
                <span className="text-xs text-muted">
                  {entry.debit}{' '}
                  <span className="font-mono">
                    {debitAccount}, {vatLine?.account ?? '1331'}
                  </span>{' '}
                  / {entry.credit} <span className="font-mono">{creditLine?.account ?? '331'}</span>
                </span>
                {approved ? (
                  <button
                    key="reset-btn"
                    ref={approveActionRef}
                    type="button"
                    disabled={activeStep !== 'approve' || paletteOpen}
                    tabIndex={activeStep === 'approve' && !paletteOpen ? 0 : -1}
                    onKeyDown={(event) => {
                      if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault();
                      }
                    }}
                    onClick={(event) => {
                      if (event.detail > 1) return;
                      dispatch({ type: 'reset-demo' }, 'approve-btn');
                    }}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-line-strong/70 bg-surface px-3.5 py-2 text-xs font-medium text-fg hover:bg-surface-2"
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    {tour.replay}
                  </button>
                ) : (
                  <button
                    key="approve-btn"
                    ref={approveActionRef}
                    type="button"
                    disabled={activeStep !== 'approve' || paletteOpen}
                    tabIndex={activeStep === 'approve' && !paletteOpen ? 0 : -1}
                    onKeyDown={(event) => {
                      if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault();
                      }
                    }}
                    onClick={() => dispatch({ type: 'approve-confirm' }, 'approve-btn')}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-md bg-accent px-4 py-2 text-xs font-semibold text-accent-fg hover:bg-accent/90"
                  >
                    <Check className="size-3.5" strokeWidth={2.5} aria-hidden="true" />
                    {p.approveCta}
                  </button>
                )}
              </div>
            </div>

            <p role="status" aria-live="polite" className="sr-only">
              {approved ? `${p.approvedTitle}. ${p.approvedMeta.replace('152', debitAccount)}` : ''}
            </p>

            {/* Interactive Cmd+K command bar preview overlaid inside the same fixed-height frame (zero CLS) */}
            <div
              id="tour-palette"
              role="region"
              aria-label={p.paletteLabel}
              aria-hidden={!paletteOpen}
              className={
                paletteOpen
                  ? 'col-start-1 row-start-1 z-20 flex min-w-0 flex-col justify-between gap-3 rounded-lg border border-line-strong bg-surface p-4'
                  : 'hidden'
              }
            >
              <div>
                <div className="flex items-center justify-between gap-2 border-b border-line pb-2.5">
                  <span className="inline-flex items-center gap-2 text-xs font-semibold text-fg">
                    <Command className="size-3.5 text-accent-ink" aria-hidden="true" />
                    {p.paletteLabel}
                  </span>
                  <button
                    type="button"
                    disabled={!paletteOpen}
                    tabIndex={paletteOpen ? 0 : -1}
                    onClick={() => dispatch({ type: 'close-palette' }, 'palette-trigger')}
                    aria-label={p.paletteClose}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md border border-line bg-surface text-muted hover:bg-surface-2 hover:text-fg"
                  >
                    <X className="size-4" aria-hidden="true" />
                  </button>
                </div>
                <p className="mt-2 text-xs text-muted">{p.paletteHint}</p>
                <ul className="mt-2.5 flex flex-col gap-1.5">
                  {p.paletteCommands.map((cmd, index) => (
                    <li key={cmd.id}>
                      <button
                        ref={index === 0 ? paletteFirstBtnRef : undefined}
                        type="button"
                        disabled={!paletteOpen}
                        tabIndex={paletteOpen ? 0 : -1}
                        onClick={() => dispatch({ type: 'palette-command', id: cmd.id }, 'tab')}
                        className="flex min-h-11 w-full items-center justify-between gap-2 rounded-md border border-line bg-bg px-3 py-2 text-left text-xs font-medium text-fg hover:border-accent hover:bg-accent-soft"
                      >
                        <span className="min-w-0 truncate">{cmd.label}</span>
                        <Kbd small>{cmd.shortcut}</Kbd>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Section>
  );
}
