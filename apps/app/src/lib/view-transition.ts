// SPDX-License-Identifier: AGPL-3.0-only
// Shared progressive Same-Document View Transition helpers (#9303, #9216):
// feature-detects document.startViewTransition, respects prefers-reduced-motion: reduce,
// wraps React updates in flushSync, prevents duplicate view-transition-names, handles
// InvalidStateError / interrupted transitions safely, and restores focus cleanly.
import { flushSync } from 'react-dom';
import {
  supportsViewTransitions,
  type ViewTransitionDocumentLike,
  type ViewTransitionLike,
  type ViewTransitionWindowLike,
} from './view-transitions.ts';

export function startSafeViewTransition(update: () => void | Promise<void>): void {
  if (
    typeof document === 'undefined' ||
    typeof document.startViewTransition !== 'function' ||
    (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  ) {
    void update();
    return;
  }

  const t = document.startViewTransition(update);
  t?.ready?.catch(() => {});
  t?.finished?.catch(() => {});
}

export interface FocusTargetLike {
  focus: (options?: FocusOptions) => void;
  isConnected?: boolean | undefined;
}

export interface TransitionElementLike {
  getAttribute: (name: string) => string | null;
  style: {
    viewTransitionName?: string | undefined;
    setProperty?: (name: string, value: string) => void;
    removeProperty?: (name: string) => unknown;
  };
}

export interface TransitionRootLike {
  querySelectorAll?: (selector: string) => ArrayLike<TransitionElementLike>;
}

export interface ViewTransitionHostDocumentLike extends ViewTransitionDocumentLike {
  documentElement?: TransitionRootLike | null | undefined;
  body?: TransitionRootLike | null | undefined;
}

export interface RunViewTransitionOptions {
  focusTarget?: FocusTargetLike | (() => FocusTargetLike | null | undefined) | null | undefined;
  cardMorph?: boolean | undefined;
  root?: TransitionRootLike | null | undefined;
  doc?: ViewTransitionHostDocumentLike | undefined;
  win?: ViewTransitionWindowLike | undefined;
  onFinish?: (() => void) | undefined;
}

function hashIdentSuffix(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** Builds a valid, deterministic CSS <custom-ident> view-transition-name for a project task card. */
export function taskViewTransitionName(taskId: string): string {
  const trimmed = taskId.trim();
  if (trimmed !== '' && /^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    return `project-task-${trimmed}`;
  }
  const sanitized = trimmed
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const prefix = sanitized !== '' ? sanitized : 'item';
  return `project-task-${prefix}-${hashIdentSuffix(taskId)}`;
}

function resolveScopeRoot(
  root: TransitionRootLike | null | undefined,
  doc: ViewTransitionHostDocumentLike | undefined,
): TransitionRootLike | null {
  if (root && typeof root.querySelectorAll === 'function') return root;
  if (doc?.documentElement && typeof doc.documentElement.querySelectorAll === 'function') {
    return doc.documentElement;
  }
  if (doc?.body && typeof doc.body.querySelectorAll === 'function') {
    return doc.body;
  }
  return null;
}

function applyCardTransitionNames(
  scopeRoot: TransitionRootLike | null,
  touched: Set<TransitionElementLike>,
): void {
  if (!scopeRoot || typeof scopeRoot.querySelectorAll !== 'function') return;
  const nodes = scopeRoot.querySelectorAll('[data-vt-task-id]');
  const seenNames = new Set<string>();
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (!el) continue;
    const rawId = el.getAttribute('data-vt-task-id');
    if (!rawId) continue;
    const vtName = taskViewTransitionName(rawId);
    if (seenNames.has(vtName)) {
      if (el.style.viewTransitionName) {
        el.style.viewTransitionName = '';
        el.style.removeProperty?.('view-transition-name');
      }
      continue;
    }
    seenNames.add(vtName);
    el.style.viewTransitionName = vtName;
    el.style.setProperty?.('view-transition-class', 'vt-card');
    touched.add(el);
  }
}

function clearCardTransitionNames(touched: Set<TransitionElementLike>): void {
  for (const el of touched) {
    if (el.style.viewTransitionName) {
      el.style.viewTransitionName = '';
    }
    el.style.removeProperty?.('view-transition-name');
    el.style.removeProperty?.('view-transition-class');
  }
  touched.clear();
}

function applyFocusTarget(
  focusTarget: FocusTargetLike | (() => FocusTargetLike | null | undefined) | null | undefined,
): void {
  if (!focusTarget) return;
  const target = typeof focusTarget === 'function' ? focusTarget() : focusTarget;
  if (!target || typeof target.focus !== 'function' || target.isConnected === false) return;
  try {
    target.focus({ preventScroll: true });
  } catch {
    target.focus();
  }
}

let activeTransitionSeq = 0;
let activeTouchedElements: Set<TransitionElementLike> | null = null;

/**
 * Progressively wraps a synchronous DOM/React state update inside `document.startViewTransition`
 * when supported and `prefers-reduced-motion: reduce` is inactive. Falls back immediately to
 * `update()` otherwise and catches `InvalidStateError` / interrupted `AbortError` rejections.
 */
export function runViewTransition(
  update: () => void,
  options?: RunViewTransitionOptions,
): ViewTransitionLike | undefined {
  const doc = options?.doc ?? (typeof document !== 'undefined' ? (document as unknown as ViewTransitionHostDocumentLike) : undefined);
  const win = options?.win ?? (typeof window !== 'undefined' ? window : undefined);
  const cardMorph = options?.cardMorph !== false;

  if (!supportsViewTransitions(doc, win)) {
    update();
    applyFocusTarget(options?.focusTarget);
    options?.onFinish?.();
    return undefined;
  }

  const startFn = doc?.startViewTransition;
  if (typeof startFn !== 'function') {
    update();
    applyFocusTarget(options?.focusTarget);
    options?.onFinish?.();
    return undefined;
  }

  activeTransitionSeq += 1;
  const mySeq = activeTransitionSeq;
  if (activeTouchedElements) {
    clearCardTransitionNames(activeTouchedElements);
  }
  const touched = new Set<TransitionElementLike>();
  activeTouchedElements = touched;
  const scopeRoot = cardMorph ? resolveScopeRoot(options?.root, doc) : null;

  const cleanupIfLatest = () => {
    if (mySeq !== activeTransitionSeq) return;
    clearCardTransitionNames(touched);
    if (activeTouchedElements === touched) {
      activeTouchedElements = null;
    }
    options?.onFinish?.();
  };

  if (cardMorph) {
    applyCardTransitionNames(scopeRoot, touched);
  }

  let callbackRan = false;
  let updateFailed = false;

  const runCallback = () => {
    callbackRan = true;
    try {
      flushSync(update);
    } catch (err) {
      updateFailed = true;
      throw err;
    }
    if (mySeq === activeTransitionSeq) {
      if (cardMorph) {
        applyCardTransitionNames(resolveScopeRoot(options?.root, doc), touched);
      }
      applyFocusTarget(options?.focusTarget);
    }
  };

  try {
    const transition = (startFn as (cb: () => void) => ViewTransitionLike | undefined).call(doc, runCallback);
    if (!transition) {
      cleanupIfLatest();
      return undefined;
    }
    void transition.ready?.catch(() => {});
    void transition.updateCallbackDone?.catch(() => {});
    if (transition.finished && typeof transition.finished.then === 'function') {
      void transition.finished.then(cleanupIfLatest, cleanupIfLatest);
    } else if (transition.updateCallbackDone && typeof transition.updateCallbackDone.then === 'function') {
      void transition.updateCallbackDone.then(cleanupIfLatest, cleanupIfLatest);
    } else {
      cleanupIfLatest();
    }
    return transition;
  } catch (err) {
    if (updateFailed) {
      cleanupIfLatest();
      throw err;
    }
    if (!callbackRan) {
      update();
      applyFocusTarget(options?.focusTarget);
    }
    cleanupIfLatest();
    return undefined;
  }
}
