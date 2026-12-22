// SPDX-License-Identifier: AGPL-3.0-only
// Quick Add window DOM controller (ludy-desktop://ui/quick-add.html). Zero local offline persistence; sends only on explicit submit.

// Optional serverHost and userId are forward-compatible scope fields accepted by the renderer
// (populated by apps/desktop/src/main.ts, a protected trust-boundary file updated separately).
export interface QuickAddViewState {
  orgSlug: string | null;
  serverHost?: string | null;
  userId?: string | null;
  notesEnabled: boolean;
  acceleratorLabel: string;
}

interface QuickAddBridge {
  quickAddInit(): Promise<QuickAddViewState | null>;
  quickAddSubmit(draft: {
    kind: 'note' | 'todo';
    title: string;
    body: string;
    tags: string;
    dueOn: string;
    dueTime: string;
    timeZone: string;
  }): Promise<{ ok: boolean; error?: string }>;
  quickAddClose(): Promise<void>;
  quickAddOpenSettings(): Promise<void>;
  onQuickAddState(cb: (state: QuickAddViewState) => void): () => void;
}

const MAX_ORG_SLUG_CP = 80;
const MAX_SCOPE_PART_CP = 256;
const MAX_ACCELERATOR_LABEL_CP = 64;
const MAX_ERROR_TEXT_CP = 280;
const MAX_TIME_ZONE_CP = 64;
const DEFAULT_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
const CONTROL_AND_BIDI_RE =
  /(?:(?!\u200D)[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180E\u2061-\u2064\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}])+/gu;
const NON_EMOJI_ZWJ_RE =
  /(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D+|\u200D+(?!\p{Extended_Pictographic})/gu;
const COMBINING_OR_JOINER_CP_RE = /^(?:\p{M}|\u200D|\uFE0E|\uFE0F|\p{Emoji_Modifier})$/u;
const TIME_ZONE_SAFE_RE = /^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/;

const activeDisposersByWindow = new WeakMap<object, () => void>();
const activeDisposersByDocument = new WeakMap<object, () => void>();

let cachedGraphemeSegmenter: Intl.Segmenter | null | undefined;

type OwnReadResult =
  | { readonly ok: true; readonly found: true; readonly value: unknown }
  | { readonly ok: true; readonly found: false; readonly value: undefined }
  | { readonly ok: false; readonly found: false; readonly value: undefined };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnSafe(obj: object, key: string): OwnReadResult {
  try {
    if (!Object.hasOwn(obj, key)) {
      return { ok: true, found: false, value: undefined };
    }
    return { ok: true, found: true, value: (obj as Record<string, unknown>)[key] };
  } catch {
    return { ok: false, found: false, value: undefined };
  }
}

function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (cachedGraphemeSegmenter !== undefined) return cachedGraphemeSegmenter;
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      cachedGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    } else {
      cachedGraphemeSegmenter = null;
    }
  } catch {
    cachedGraphemeSegmenter = null;
  }
  return cachedGraphemeSegmenter;
}

function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

function stripInvisibleUiText(raw: string): string {
  return raw
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(NON_EMOJI_ZWJ_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

function clampByGraphemeClusters(clean: string, limit: number): string {
  if (clean.length <= limit) return clean;
  const segmenter = getGraphemeSegmenter();
  if (segmenter) {
    let out = '';
    let usedCodePoints = 0;
    for (const { segment } of segmenter.segment(clean)) {
      const segCodePoints = countCodePoints(segment);
      if (usedCodePoints + segCodePoints > limit) break;
      out += segment;
      usedCodePoints += segCodePoints;
    }
    return out.replace(/\u200D+$/u, '').trimEnd();
  }
  const codePoints = Array.from(clean);
  if (codePoints.length <= limit) return clean;
  let end = limit;
  while (
    end > 0 &&
    end < codePoints.length &&
    (COMBINING_OR_JOINER_CP_RE.test(codePoints[end]!) || codePoints[end - 1] === '\u200D')
  ) {
    end -= 1;
  }
  return codePoints.slice(0, end).join('').replace(/\u200D+$/u, '').trimEnd();
}

export function sanitizeUiText(raw: unknown, maxCodePoints = 200): string {
  if (typeof raw !== 'string') return '';
  if (typeof maxCodePoints !== 'number' || !Number.isFinite(maxCodePoints)) return '';
  const limit = Math.floor(maxCodePoints);
  if (limit <= 0) return '';
  const clean = stripInvisibleUiText(raw);
  if (clean.length === 0) return '';
  return clampByGraphemeClusters(clean, limit);
}

export function normalizeQuickAddState(raw: unknown): QuickAddViewState | null {
  if (!isPlainObject(raw)) return null;
  const notesEnabledRead = readOwnSafe(raw, 'notesEnabled');
  const orgSlugRead = readOwnSafe(raw, 'orgSlug');
  const serverHostRead = readOwnSafe(raw, 'serverHost');
  const userIdRead = readOwnSafe(raw, 'userId');
  const acceleratorLabelRead = readOwnSafe(raw, 'acceleratorLabel');
  if (
    !notesEnabledRead.ok ||
    !orgSlugRead.ok ||
    !serverHostRead.ok ||
    !userIdRead.ok ||
    !acceleratorLabelRead.ok
  ) {
    return null;
  }

  const rawNotesEnabled = notesEnabledRead.value;
  const rawOrgSlug = orgSlugRead.value;
  const rawServerHost = serverHostRead.value;
  const rawUserId = userIdRead.value;
  const rawAcceleratorLabel = acceleratorLabelRead.value;

  if (typeof rawNotesEnabled !== 'boolean') return null;
  if (rawOrgSlug !== null && rawOrgSlug !== undefined && typeof rawOrgSlug !== 'string') return null;
  if (rawServerHost !== null && rawServerHost !== undefined && typeof rawServerHost !== 'string') return null;
  if (rawUserId !== null && rawUserId !== undefined && typeof rawUserId !== 'string') return null;
  if (
    rawAcceleratorLabel !== null &&
    rawAcceleratorLabel !== undefined &&
    typeof rawAcceleratorLabel !== 'string'
  ) {
    return null;
  }

  const orgSlugClean = sanitizeUiText(rawOrgSlug, MAX_ORG_SLUG_CP);
  const serverHostClean = sanitizeUiText(rawServerHost, MAX_SCOPE_PART_CP).toLowerCase();
  const userIdClean = sanitizeUiText(rawUserId, MAX_SCOPE_PART_CP);
  const acceleratorLabel = sanitizeUiText(rawAcceleratorLabel, MAX_ACCELERATOR_LABEL_CP);

  return {
    orgSlug: orgSlugClean.length > 0 ? orgSlugClean : null,
    serverHost: serverHostClean.length > 0 ? serverHostClean : null,
    userId: userIdClean.length > 0 ? userIdClean : null,
    notesEnabled: rawNotesEnabled,
    acceleratorLabel,
  };
}

export function browserTimeZone(): string {
  try {
    const raw = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof raw !== 'string') return DEFAULT_TIME_ZONE;
    const clean = stripInvisibleUiText(raw);
    if (
      clean.length === 0 ||
      countCodePoints(clean) > MAX_TIME_ZONE_CP ||
      clean.includes('..') ||
      !TIME_ZONE_SAFE_RE.test(clean)
    ) {
      return DEFAULT_TIME_ZONE;
    }
    Intl.DateTimeFormat('en-US', { timeZone: clean });
    return clean;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

function isImeComposing(ev: KeyboardEvent): boolean {
  return Boolean(ev.isComposing) || ev.keyCode === 229;
}

export function scopeKeyFor(
  state: Pick<QuickAddViewState, 'orgSlug' | 'serverHost' | 'userId'> | null | undefined,
): string | null {
  if (!isPlainObject(state)) return null;
  const orgSlugRead = readOwnSafe(state, 'orgSlug');
  const serverHostRead = readOwnSafe(state, 'serverHost');
  const userIdRead = readOwnSafe(state, 'userId');
  if (!orgSlugRead.ok || !serverHostRead.ok || !userIdRead.ok) return null;
  if (typeof orgSlugRead.value !== 'string') return null;
  if (
    serverHostRead.value !== null &&
    serverHostRead.value !== undefined &&
    typeof serverHostRead.value !== 'string'
  ) {
    return null;
  }
  if (userIdRead.value !== null && userIdRead.value !== undefined && typeof userIdRead.value !== 'string') {
    return null;
  }
  const orgSlug = sanitizeUiText(orgSlugRead.value, MAX_ORG_SLUG_CP);
  if (!orgSlug) return null;
  const serverHost = sanitizeUiText(serverHostRead.value, MAX_SCOPE_PART_CP).toLowerCase();
  const userId = sanitizeUiText(userIdRead.value, MAX_SCOPE_PART_CP);
  return JSON.stringify([serverHost, orgSlug, userId]);
}

function safeInvokeVoid(fn: () => Promise<void>): void {
  try {
    void Promise.resolve(fn()).catch(() => undefined);
  } catch {
    // Ignore synchronous IPC bridge errors on auxiliary window actions.
  }
}

export function bootQuickAddUi(): () => void {
  const noop = () => undefined;
  if (typeof window === 'undefined' || typeof document === 'undefined') return noop;
  const win = window;
  const doc = document;
  if (!win || typeof win !== 'object' || !doc || typeof doc !== 'object') return noop;
  const bridgeRead = readOwnSafe(win as unknown as object, 'ludyDesktopBridge');
  if (!bridgeRead.ok || !bridgeRead.found || !isPlainObject(bridgeRead.value)) return noop;
  const bridgeObj = bridgeRead.value;
  const readBridgeFn = <T extends (...args: never[]) => unknown>(key: string): T | null => {
    const read = readOwnSafe(bridgeObj, key);
    return read.ok && read.found && typeof read.value === 'function' ? (read.value as T) : null;
  };
  const quickAddInitFn = readBridgeFn<QuickAddBridge['quickAddInit']>('quickAddInit');
  const quickAddSubmitFn = readBridgeFn<QuickAddBridge['quickAddSubmit']>('quickAddSubmit');
  const quickAddCloseFn = readBridgeFn<QuickAddBridge['quickAddClose']>('quickAddClose');
  const quickAddOpenSettingsFn = readBridgeFn<QuickAddBridge['quickAddOpenSettings']>('quickAddOpenSettings');
  const onQuickAddStateFn = readBridgeFn<QuickAddBridge['onQuickAddState']>('onQuickAddState');

  const contextEl = doc.getElementById('quick-add-context');
  const reconnectWarning = doc.getElementById('reconnect-warning');
  const openSettingsBtn = doc.getElementById('open-settings-btn') as HTMLButtonElement | null;
  const form = doc.getElementById('quick-add-form') as HTMLFormElement | null;
  const kindNoteBtn = doc.getElementById('kind-note') as HTMLButtonElement | null;
  const kindTodoBtn = doc.getElementById('kind-todo') as HTMLButtonElement | null;
  const titleInput = doc.getElementById('quick-title') as HTMLInputElement | null;
  const bodyLabel = doc.getElementById('body-label');
  const bodyInput = doc.getElementById('quick-body') as HTMLTextAreaElement | null;
  const noteFields = doc.getElementById('note-fields');
  const tagsInput = doc.getElementById('quick-tags') as HTMLInputElement | null;
  const todoFields = doc.getElementById('todo-fields');
  const dueOnInput = doc.getElementById('quick-due-on') as HTMLInputElement | null;
  const dueTimeInput = doc.getElementById('quick-due-time') as HTMLInputElement | null;
  const errorBox = doc.getElementById('quick-error');
  const statusBox = doc.getElementById('quick-status');
  const cancelBtn = doc.getElementById('quick-cancel') as HTMLButtonElement | null;
  const submitBtn = doc.getElementById('quick-submit') as HTMLButtonElement | null;

  if (
    !contextEl ||
    !reconnectWarning ||
    !openSettingsBtn ||
    !form ||
    !kindNoteBtn ||
    !kindTodoBtn ||
    !titleInput ||
    !bodyLabel ||
    !bodyInput ||
    !noteFields ||
    !tagsInput ||
    !todoFields ||
    !dueOnInput ||
    !dueTimeInput ||
    !errorBox ||
    !statusBox ||
    !cancelBtn ||
    !submitBtn
  ) {
    return noop;
  }

  const winObj = win as unknown as object;
  const docObj = doc as unknown as object;
  const prevWinDispose = activeDisposersByWindow.get(winObj);
  if (prevWinDispose) {
    try {
      prevWinDispose();
    } catch {
      // Ignore teardown errors from any prior instance.
    }
  }
  const prevDocDispose = activeDisposersByDocument.get(docObj);
  if (prevDocDispose && prevDocDispose !== prevWinDispose) {
    try {
      prevDocDispose();
    } catch {
      // Ignore teardown errors from any prior instance.
    }
  }

  let kind: 'note' | 'todo' = 'note';
  let busy = false;
  let notesEnabledState = false;
  let savedOk = false;
  let suppressAutoClose = false;
  let composing = false;
  let disposed = false;
  let receivedPushedState = false;
  let initFailed = false;
  let lastScopeKey: string | null | undefined = undefined;
  let stateEpoch = 0;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribeState: (() => void) | null = null;

  const clearPendingClose = () => {
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  };

  const isFormLocked = (): boolean => busy || savedOk || !notesEnabledState || initFailed;

  const syncKindLock = () => {
    const locked = isFormLocked();
    if (locked) {
      kindNoteBtn.setAttribute?.('aria-disabled', 'true');
      kindTodoBtn.setAttribute?.('aria-disabled', 'true');
    } else {
      kindNoteBtn.removeAttribute?.('aria-disabled');
      kindTodoBtn.removeAttribute?.('aria-disabled');
    }
  };

  const syncInputLock = () => {
    const locked = isFormLocked();
    titleInput.disabled = locked;
    bodyInput.disabled = locked;
    tagsInput.disabled = locked;
    dueOnInput.disabled = locked;
    dueTimeInput.disabled = locked || dueOnInput.value.trim().length === 0;
    if (busy) {
      form.setAttribute?.('aria-busy', 'true');
    } else {
      form.removeAttribute?.('aria-busy');
    }
  };

  const clearInvalid = () => {
    titleInput.removeAttribute?.('aria-invalid');
    bodyInput.removeAttribute?.('aria-invalid');
    tagsInput.removeAttribute?.('aria-invalid');
    dueOnInput.removeAttribute?.('aria-invalid');
    dueTimeInput.removeAttribute?.('aria-invalid');
  };

  const clearStatus = () => {
    statusBox.textContent = '';
    statusBox.classList.add('hidden');
  };

  const clearDraftFields = () => {
    titleInput.value = '';
    bodyInput.value = '';
    tagsInput.value = '';
    dueOnInput.value = '';
    dueTimeInput.value = '';
    dueTimeInput.disabled = true;
  };

  const flagFieldError = (msg: string) => {
    const lower = msg.normalize('NFC').toLowerCase();
    let target: HTMLElement = titleInput;
    if (kind === 'todo' && lower.includes('ngày hạn')) {
      target = dueOnInput;
    } else if (kind === 'todo' && lower.includes('giờ hạn')) {
      target = dueTimeInput.disabled ? dueOnInput : dueTimeInput;
    } else if (kind === 'note' && lower.includes('thẻ')) {
      target = tagsInput;
    } else if (lower.includes('nội dung') || lower.includes('chi tiết')) {
      target = bodyInput;
    }
    target.setAttribute?.('aria-invalid', 'true');
    if (!(target as { disabled?: boolean }).disabled) {
      target.focus?.();
    } else if (!titleInput.disabled) {
      titleInput.focus?.();
    }
  };

  const applyKindUi = (next: 'note' | 'todo') => {
    kind = next;
    kindNoteBtn.setAttribute('aria-checked', String(next === 'note'));
    kindTodoBtn.setAttribute('aria-checked', String(next === 'todo'));
    kindNoteBtn.tabIndex = next === 'note' ? 0 : -1;
    kindTodoBtn.tabIndex = next === 'todo' ? 0 : -1;
    if (next === 'note') {
      noteFields.classList.remove('hidden');
      todoFields.classList.add('hidden');
      bodyLabel.textContent = 'Nội dung (tùy chọn)';
      bodyInput.placeholder = 'Ghi nhanh ý chính...';
    } else {
      noteFields.classList.add('hidden');
      todoFields.classList.remove('hidden');
      bodyLabel.textContent = 'Chi tiết (tùy chọn)';
      bodyInput.placeholder = 'Mô tả thêm cho việc cần làm...';
    }
  };

  const setKind = (next: 'note' | 'todo') => {
    if (disposed || isFormLocked()) return;
    applyKindUi(next);
  };

  const setError = (msg: string | null) => {
    if (msg) {
      errorBox.textContent = msg;
      errorBox.classList.remove('hidden');
      clearStatus();
    } else {
      errorBox.textContent = '';
      errorBox.classList.add('hidden');
    }
  };

  const resetFormState = () => {
    composing = false;
    applyKindUi('note');
    clearDraftFields();
    clearInvalid();
    setError(null);
    clearStatus();
  };

  const applyState = (state: QuickAddViewState, fromPush: boolean): { scopeChanged: boolean; recoveredAccess: boolean } => {
    const nextScopeKey = scopeKeyFor(state);
    const nextNotesEnabled = Boolean(state.orgSlug) && state.notesEnabled;
    const scopeChanged = lastScopeKey !== undefined && nextScopeKey !== lastScopeKey;
    const signedOut = nextScopeKey === null;
    const wasUnavailable = !notesEnabledState || initFailed;
    lastScopeKey = nextScopeKey;

    clearPendingClose();
    if (fromPush) {
      composing = false;
    }
    if (initFailed) {
      initFailed = false;
      setError(null);
    }

    if (scopeChanged || signedOut) {
      stateEpoch += 1;
      busy = false;
      savedOk = false;
      suppressAutoClose = false;
      submitBtn.textContent = 'Lưu vào Ludy';
      resetFormState();
    } else if (fromPush) {
      if (busy && !nextNotesEnabled) {
        stateEpoch += 1;
        busy = false;
        savedOk = false;
        suppressAutoClose = false;
        submitBtn.textContent = 'Lưu vào Ludy';
        clearStatus();
      } else if (busy) {
        // Keep the in-flight same-org submit locked to prevent duplicate submissions,
        // but suppress post-save auto-close so a reopened window stays open.
        suppressAutoClose = true;
      } else if (savedOk) {
        stateEpoch += 1;
        savedOk = false;
        suppressAutoClose = false;
        clearStatus();
      }
    } else {
      savedOk = false;
      suppressAutoClose = false;
    }

    notesEnabledState = nextNotesEnabled;
    const safeOrgSlug = state.orgSlug ? sanitizeUiText(state.orgSlug, MAX_ORG_SLUG_CP) : '';
    const safeAccel = sanitizeUiText(state.acceleratorLabel, MAX_ACCELERATOR_LABEL_CP);
    contextEl.textContent = safeOrgSlug
      ? safeAccel
        ? `Tổ chức: ${safeOrgSlug} · Phím tắt: ${safeAccel} · Chỉ lưu riêng tư khi bạn bấm Lưu`
        : `Tổ chức: ${safeOrgSlug} · Chỉ lưu riêng tư khi bạn bấm Lưu`
      : 'Chưa đăng nhập · Mở biểu tượng Ludy trên khay hệ thống để đăng nhập';
    if (notesEnabledState) {
      reconnectWarning.classList.add('hidden');
      submitBtn.disabled = busy || savedOk;
    } else {
      reconnectWarning.classList.remove('hidden');
      submitBtn.disabled = true;
    }
    syncKindLock();
    syncInputLock();
    return { scopeChanged, recoveredAccess: wasUnavailable && notesEnabledState };
  };

  const closeWindow = () => {
    if (disposed) return;
    clearPendingClose();
    if (quickAddCloseFn) {
      safeInvokeVoid(() => quickAddCloseFn.call(bridgeObj));
    }
  };

  const selectByArrow = (event: KeyboardEvent) => {
    if (
      disposed ||
      isFormLocked() ||
      event.repeat ||
      composing ||
      isImeComposing(event) ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    ) {
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const next = kind === 'note' ? 'todo' : 'note';
      setKind(next);
      (next === 'note' ? kindNoteBtn : kindTodoBtn).focus();
    }
  };

  const onKindNoteClick = () => setKind('note');
  const onKindTodoClick = () => setKind('todo');
  const onTitleInput = () => titleInput.removeAttribute?.('aria-invalid');
  const onBodyInput = () => bodyInput.removeAttribute?.('aria-invalid');
  const onTagsInput = () => tagsInput.removeAttribute?.('aria-invalid');
  const onDueOnSync = () => {
    dueOnInput.removeAttribute?.('aria-invalid');
    dueTimeInput.removeAttribute?.('aria-invalid');
    const hasDueOn = dueOnInput.value.trim().length > 0;
    if (!hasDueOn) dueTimeInput.value = '';
    dueTimeInput.disabled = isFormLocked() || !hasDueOn;
  };
  const onDueTimeSync = () => dueTimeInput.removeAttribute?.('aria-invalid');
  const onCompositionStart = () => {
    composing = true;
  };
  const onCompositionEnd = () => {
    composing = false;
  };
  const onWindowBlur = () => {
    composing = false;
  };
  const onVisibilityChange = () => {
    if (doc.hidden) composing = false;
  };
  const onInputEnterKeydown = (event: KeyboardEvent) => {
    if (disposed || event.key !== 'Enter' || event.metaKey || event.ctrlKey) return;
    if (event.repeat || composing || isImeComposing(event)) {
      event.preventDefault();
    }
  };
  const onCancelClick = () => closeWindow();
  const onOpenSettingsClick = () => {
    if (disposed) return;
    if (quickAddOpenSettingsFn) {
      safeInvokeVoid(() => quickAddOpenSettingsFn.call(bridgeObj));
    }
  };

  const onFormSubmit = async (event: Event) => {
    event.preventDefault();
    if (disposed || composing || busy || savedOk || !notesEnabledState || initFailed) return;
    clearInvalid();
    setError(null);
    clearStatus();

    if (stripInvisibleUiText(titleInput.value).length === 0) {
      const msg = 'Hãy nhập tiêu đề trước khi lưu.';
      setError(msg);
      titleInput.setAttribute?.('aria-invalid', 'true');
      titleInput.focus?.();
      return;
    }
    const dueOnTrimmed = dueOnInput.value.trim();
    const dueTimeTrimmed = dueTimeInput.value.trim();
    if (kind === 'todo' && dueTimeTrimmed.length > 0 && dueOnTrimmed.length === 0) {
      const msg = 'Hãy chọn ngày hạn trước khi đặt giờ hạn.';
      setError(msg);
      dueOnInput.setAttribute?.('aria-invalid', 'true');
      dueOnInput.focus?.();
      return;
    }

    const submitEpoch = stateEpoch;
    const submittedKind = kind;
    const submittedTitle = titleInput.value;
    const submittedBody = bodyInput.value;
    const submittedTags = submittedKind === 'note' ? tagsInput.value : '';
    const submittedDueOn = submittedKind === 'todo' ? dueOnTrimmed : '';
    const submittedDueTime = submittedKind === 'todo' && submittedDueOn !== '' ? dueTimeTrimmed : '';
    suppressAutoClose = false;
    busy = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Đang lưu...';
    syncKindLock();
    syncInputLock();
    let fieldErrorToFlag: string | null = null;
    try {
      if (!quickAddSubmitFn) {
        throw new Error('MISSING_QUICK_ADD_SUBMIT');
      }
      const result: unknown = await quickAddSubmitFn.call(bridgeObj, {
        kind: submittedKind,
        title: submittedTitle,
        body: submittedBody,
        tags: submittedTags,
        dueOn: submittedDueOn,
        dueTime: submittedDueTime,
        timeZone: browserTimeZone(),
      });
      if (disposed || submitEpoch !== stateEpoch) return;
      const isPlainResult = isPlainObject(result);
      const okRead = isPlainResult ? readOwnSafe(result, 'ok') : null;
      const ok = Boolean(okRead && okRead.ok && okRead.found && okRead.value === true);
      if (!ok) {
        const errRead = isPlainResult && okRead?.ok ? readOwnSafe(result, 'error') : null;
        const rawErr = errRead && errRead.ok && errRead.found ? errRead.value : undefined;
        const msg = sanitizeUiText(rawErr, MAX_ERROR_TEXT_CP) || 'Không lưu được, hãy thử lại.';
        setError(msg);
        fieldErrorToFlag = msg;
        return;
      }
      clearDraftFields();
      statusBox.textContent =
        submittedKind === 'note' ? 'Đã lưu ghi chú riêng tư vào Ludy.' : 'Đã lưu việc cần làm vào Ludy.';
      statusBox.classList.remove('hidden');
      clearPendingClose();
      if (suppressAutoClose) {
        savedOk = false;
        suppressAutoClose = false;
      } else {
        savedOk = true;
        closeTimer = setTimeout(() => {
          closeTimer = null;
          if (disposed || submitEpoch !== stateEpoch) return;
          if (quickAddCloseFn) {
            safeInvokeVoid(() => quickAddCloseFn.call(bridgeObj));
          }
        }, 1200);
      }
    } catch {
      if (disposed || submitEpoch !== stateEpoch) return;
      setError('Không lưu được, hãy thử lại.');
    } finally {
      if (!disposed && submitEpoch === stateEpoch) {
        busy = false;
        suppressAutoClose = false;
        submitBtn.disabled = savedOk || !notesEnabledState || initFailed;
        submitBtn.textContent = 'Lưu vào Ludy';
        syncKindLock();
        syncInputLock();
        const activeEl = doc.activeElement;
        if (fieldErrorToFlag) {
          flagFieldError(fieldErrorToFlag);
        } else if (
          !savedOk &&
          notesEnabledState &&
          !initFailed &&
          (!activeEl || activeEl === doc.body || activeEl === submitBtn)
        ) {
          titleInput.focus?.();
        }
      }
    }
  };

  const triggerFormSubmit = () => {
    if (typeof form.requestSubmit === 'function') {
      try {
        form.requestSubmit();
        return;
      } catch {
        // Fall back to direct submit handler when requestSubmit throws.
      }
    }
    void onFormSubmit({ preventDefault: () => undefined } as Event);
  };

  const onWindowKeydown = (event: KeyboardEvent) => {
    if (disposed || event.repeat || composing || isImeComposing(event)) return;
    if (event.key === 'Escape') {
      if (busy || event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      closeWindow();
    } else if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key === 'Enter') {
      event.preventDefault();
      if (!busy && !savedOk && notesEnabledState && !initFailed && !submitBtn.disabled) {
        triggerFormSubmit();
      }
    }
  };

  kindNoteBtn.addEventListener('click', onKindNoteClick);
  kindTodoBtn.addEventListener('click', onKindTodoClick);
  kindNoteBtn.addEventListener('keydown', selectByArrow);
  kindTodoBtn.addEventListener('keydown', selectByArrow);

  titleInput.addEventListener('input', onTitleInput);
  titleInput.addEventListener('keydown', onInputEnterKeydown);
  titleInput.addEventListener('compositionstart', onCompositionStart);
  titleInput.addEventListener('compositionend', onCompositionEnd);

  bodyInput.addEventListener('input', onBodyInput);
  bodyInput.addEventListener('compositionstart', onCompositionStart);
  bodyInput.addEventListener('compositionend', onCompositionEnd);

  tagsInput.addEventListener('input', onTagsInput);
  tagsInput.addEventListener('keydown', onInputEnterKeydown);
  tagsInput.addEventListener('compositionstart', onCompositionStart);
  tagsInput.addEventListener('compositionend', onCompositionEnd);

  dueOnInput.addEventListener('input', onDueOnSync);
  dueOnInput.addEventListener('change', onDueOnSync);
  dueOnInput.addEventListener('keydown', onInputEnterKeydown);

  dueTimeInput.addEventListener('input', onDueTimeSync);
  dueTimeInput.addEventListener('change', onDueTimeSync);
  dueTimeInput.addEventListener('keydown', onInputEnterKeydown);

  cancelBtn.addEventListener('click', onCancelClick);
  openSettingsBtn.addEventListener('click', onOpenSettingsClick);

  win.addEventListener?.('keydown', onWindowKeydown);
  win.addEventListener?.('blur', onWindowBlur);
  doc.addEventListener?.('visibilitychange', onVisibilityChange);

  form.addEventListener('submit', onFormSubmit);
  form.addEventListener('compositionstart', onCompositionStart);
  form.addEventListener('compositionend', onCompositionEnd);

  // Start locked with synchronized note DOM state until initial or pushed state confirms notes access.
  applyKindUi('note');
  submitBtn.textContent = 'Lưu vào Ludy';
  submitBtn.disabled = true;
  syncKindLock();
  syncInputLock();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stateEpoch += 1;
    clearPendingClose();
    if (activeDisposersByWindow.get(winObj) === dispose) {
      activeDisposersByWindow.delete(winObj);
    }
    if (activeDisposersByDocument.get(docObj) === dispose) {
      activeDisposersByDocument.delete(docObj);
    }
    if (typeof unsubscribeState === 'function') {
      const unsub = unsubscribeState;
      unsubscribeState = null;
      try {
        unsub();
      } catch {
        // Ensure a throwing unsubscribe never prevents DOM/window listener cleanup.
      }
    }
    win.removeEventListener?.('keydown', onWindowKeydown);
    win.removeEventListener?.('blur', onWindowBlur);
    win.removeEventListener?.('pagehide', dispose);
    win.removeEventListener?.('beforeunload', dispose);
    doc.removeEventListener?.('visibilitychange', onVisibilityChange);

    kindNoteBtn.removeEventListener?.('click', onKindNoteClick);
    kindTodoBtn.removeEventListener?.('click', onKindTodoClick);
    kindNoteBtn.removeEventListener?.('keydown', selectByArrow);
    kindTodoBtn.removeEventListener?.('keydown', selectByArrow);

    titleInput.removeEventListener?.('input', onTitleInput);
    titleInput.removeEventListener?.('keydown', onInputEnterKeydown);
    titleInput.removeEventListener?.('compositionstart', onCompositionStart);
    titleInput.removeEventListener?.('compositionend', onCompositionEnd);

    bodyInput.removeEventListener?.('input', onBodyInput);
    bodyInput.removeEventListener?.('compositionstart', onCompositionStart);
    bodyInput.removeEventListener?.('compositionend', onCompositionEnd);

    tagsInput.removeEventListener?.('input', onTagsInput);
    tagsInput.removeEventListener?.('keydown', onInputEnterKeydown);
    tagsInput.removeEventListener?.('compositionstart', onCompositionStart);
    tagsInput.removeEventListener?.('compositionend', onCompositionEnd);

    dueOnInput.removeEventListener?.('input', onDueOnSync);
    dueOnInput.removeEventListener?.('change', onDueOnSync);
    dueOnInput.removeEventListener?.('keydown', onInputEnterKeydown);

    dueTimeInput.removeEventListener?.('input', onDueTimeSync);
    dueTimeInput.removeEventListener?.('change', onDueTimeSync);
    dueTimeInput.removeEventListener?.('keydown', onInputEnterKeydown);

    cancelBtn.removeEventListener?.('click', onCancelClick);
    openSettingsBtn.removeEventListener?.('click', onOpenSettingsClick);

    form.removeEventListener?.('submit', onFormSubmit);
    form.removeEventListener?.('compositionstart', onCompositionStart);
    form.removeEventListener?.('compositionend', onCompositionEnd);
  };

  activeDisposersByWindow.set(winObj, dispose);
  activeDisposersByDocument.set(docObj, dispose);
  win.addEventListener?.('pagehide', dispose);
  win.addEventListener?.('beforeunload', dispose);

  if (onQuickAddStateFn) {
    try {
      const unsub = onQuickAddStateFn.call(bridgeObj, (rawState) => {
        if (disposed) return;
        const state = normalizeQuickAddState(rawState);
        if (!state) return;
        receivedPushedState = true;
        const { scopeChanged, recoveredAccess } = applyState(state, true);
        if (!notesEnabledState) {
          openSettingsBtn.focus();
        } else if (
          !busy &&
          !savedOk &&
          (scopeChanged ||
            recoveredAccess ||
            !doc.activeElement ||
            doc.activeElement === doc.body ||
            doc.activeElement === openSettingsBtn ||
            doc.activeElement === cancelBtn)
        ) {
          titleInput.focus();
        }
      });
      if (typeof unsub === 'function') {
        if (disposed) {
          try {
            unsub();
          } catch {
            // Ignore teardown errors when dispose ran re-entrantly during subscription.
          }
        } else {
          unsubscribeState = unsub;
        }
      }
    } catch {
      unsubscribeState = null;
    }
  }

  let initPromise: Promise<QuickAddViewState | null>;
  try {
    if (!quickAddInitFn) {
      initPromise = Promise.reject(new Error('MISSING_QUICK_ADD_INIT'));
    } else {
      initPromise = Promise.resolve(quickAddInitFn.call(bridgeObj));
    }
  } catch (err) {
    initPromise = Promise.reject(err);
  }
  void initPromise
    .then((rawState) => {
      if (disposed || receivedPushedState) return;
      const state = normalizeQuickAddState(rawState);
      if (!state) {
        throw new Error('INVALID_QUICK_ADD_STATE');
      }
      applyState(state, false);
      if (notesEnabledState) {
        titleInput.focus();
      } else {
        openSettingsBtn.focus();
      }
    })
    .catch(() => {
      if (disposed || receivedPushedState) return;
      initFailed = true;
      busy = false;
      savedOk = false;
      suppressAutoClose = false;
      notesEnabledState = false;
      clearPendingClose();
      reconnectWarning.classList.add('hidden');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Lưu vào Ludy';
      syncKindLock();
      syncInputLock();
      setError('Không tải được cửa sổ Lưu nhanh. Hãy đóng và mở lại cửa sổ này.');
      cancelBtn.focus?.();
    });

  return dispose;
}

if (typeof document !== 'undefined') {
  bootQuickAddUi();
}
