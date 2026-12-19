// SPDX-License-Identifier: AGPL-3.0-only
// Quick Add window DOM controller (ludy-desktop://ui/quick-add.html). Zero local offline persistence; sends only on explicit submit.

export interface QuickAddViewState {
  orgSlug: string | null;
  serverHost?: string | null;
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

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Ho_Chi_Minh';
  } catch {
    return 'Asia/Ho_Chi_Minh';
  }
}

function isImeComposing(ev: KeyboardEvent): boolean {
  return Boolean(ev.isComposing) || ev.keyCode === 229;
}

function scopeKeyFor(state: Pick<QuickAddViewState, 'orgSlug' | 'serverHost'>): string | null {
  if (!state.orgSlug) return null;
  return `${state.serverHost ?? ''}|${state.orgSlug}`;
}

function safeInvokeVoid(fn: () => Promise<void>): void {
  try {
    void Promise.resolve(fn()).catch(() => undefined);
  } catch {
    // Ignore synchronous IPC bridge errors on auxiliary window actions.
  }
}

export function bootQuickAddUi(): void {
  const bridge = (window as unknown as { ludyDesktopBridge?: QuickAddBridge }).ludyDesktopBridge;
  if (!bridge) return;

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

  const clearPendingClose = () => {
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  };

  const contextEl = document.getElementById('quick-add-context')!;
  const reconnectWarning = document.getElementById('reconnect-warning')!;
  const openSettingsBtn = document.getElementById('open-settings-btn') as HTMLButtonElement;
  const form = document.getElementById('quick-add-form') as HTMLFormElement;
  const kindNoteBtn = document.getElementById('kind-note') as HTMLButtonElement;
  const kindTodoBtn = document.getElementById('kind-todo') as HTMLButtonElement;
  const titleInput = document.getElementById('quick-title') as HTMLInputElement;
  const bodyLabel = document.getElementById('body-label')!;
  const bodyInput = document.getElementById('quick-body') as HTMLTextAreaElement;
  const noteFields = document.getElementById('note-fields')!;
  const tagsInput = document.getElementById('quick-tags') as HTMLInputElement;
  const todoFields = document.getElementById('todo-fields')!;
  const dueOnInput = document.getElementById('quick-due-on') as HTMLInputElement;
  const dueTimeInput = document.getElementById('quick-due-time') as HTMLInputElement;
  const errorBox = document.getElementById('quick-error')!;
  const statusBox = document.getElementById('quick-status')!;
  const cancelBtn = document.getElementById('quick-cancel') as HTMLButtonElement;
  const submitBtn = document.getElementById('quick-submit') as HTMLButtonElement;

  const syncKindLock = () => {
    const locked = busy || savedOk;
    if (locked) {
      kindNoteBtn.setAttribute?.('aria-disabled', 'true');
      kindTodoBtn.setAttribute?.('aria-disabled', 'true');
    } else {
      kindNoteBtn.removeAttribute?.('aria-disabled');
      kindTodoBtn.removeAttribute?.('aria-disabled');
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
    const lower = msg.toLowerCase();
    let target: HTMLElement = titleInput;
    if (lower.includes('ngày hạn')) target = dueOnInput;
    else if (lower.includes('giờ hạn')) target = dueTimeInput;
    else if (lower.includes('thẻ')) target = tagsInput;
    else if (lower.includes('nội dung') || lower.includes('chi tiết')) target = bodyInput;
    target.setAttribute?.('aria-invalid', 'true');
    target.focus?.();
  };

  const setKind = (next: 'note' | 'todo') => {
    if (disposed || busy || savedOk) return;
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
    contextEl.textContent = state.orgSlug
      ? `Tổ chức: ${state.orgSlug} · Phím tắt: ${state.acceleratorLabel} · Chỉ lưu riêng tư khi bạn bấm Lưu`
      : 'Chưa đăng nhập · Mở biểu tượng Ludy trên khay hệ thống để đăng nhập';
    if (notesEnabledState) {
      reconnectWarning.classList.add('hidden');
      submitBtn.disabled = busy || savedOk;
    } else {
      reconnectWarning.classList.remove('hidden');
      submitBtn.disabled = true;
    }
    syncKindLock();
    return { scopeChanged, recoveredAccess: wasUnavailable && notesEnabledState };
  };

  const closeWindow = () => {
    if (disposed) return;
    clearPendingClose();
    safeInvokeVoid(() => bridge.quickAddClose());
  };

  const selectByArrow = (event: KeyboardEvent) => {
    if (disposed || busy || savedOk || event.repeat || composing || isImeComposing(event)) return;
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
    if (!dueOnInput.value) dueTimeInput.value = '';
    dueTimeInput.disabled = !dueOnInput.value;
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
    if (document.hidden) composing = false;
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
    safeInvokeVoid(() => bridge.quickAddOpenSettings());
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
  dueTimeInput.disabled = !dueOnInput.value;

  cancelBtn.addEventListener('click', onCancelClick);
  openSettingsBtn.addEventListener('click', onOpenSettingsClick);

  const onWindowKeydown = (event: KeyboardEvent) => {
    if (disposed || event.repeat || composing || isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeWindow();
    } else if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (!submitBtn.disabled) form.requestSubmit();
    }
  };
  window.addEventListener?.('keydown', onWindowKeydown);
  window.addEventListener?.('blur', onWindowBlur);
  document.addEventListener?.('visibilitychange', onVisibilityChange);

  const onFormSubmit = async (event: Event) => {
    event.preventDefault();
    if (disposed || composing || busy || savedOk || !notesEnabledState) return;
    clearInvalid();
    setError(null);
    clearStatus();

    if (titleInput.value.trim().length === 0) {
      const msg = 'Hãy nhập tiêu đề trước khi lưu.';
      setError(msg);
      titleInput.setAttribute?.('aria-invalid', 'true');
      titleInput.focus?.();
      return;
    }
    if (kind === 'todo' && dueTimeInput.value.trim().length > 0 && dueOnInput.value.trim().length === 0) {
      const msg = 'Hãy chọn ngày hạn trước khi đặt giờ hạn.';
      setError(msg);
      dueOnInput.setAttribute?.('aria-invalid', 'true');
      dueOnInput.focus?.();
      return;
    }

    const submitEpoch = stateEpoch;
    const submittedKind = kind;
    suppressAutoClose = false;
    busy = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Đang lưu...';
    syncKindLock();
    try {
      const result = await bridge.quickAddSubmit({
        kind: submittedKind,
        title: titleInput.value,
        body: bodyInput.value,
        tags: tagsInput.value,
        dueOn: dueOnInput.value,
        dueTime: dueTimeInput.value,
        timeZone: browserTimeZone(),
      });
      if (disposed || submitEpoch !== stateEpoch) return;
      if (!result?.ok) {
        const msg = result?.error ?? 'Không lưu được, hãy thử lại.';
        setError(msg);
        flagFieldError(msg);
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
          safeInvokeVoid(() => bridge.quickAddClose());
        }, 1200);
      }
    } catch {
      if (disposed || submitEpoch !== stateEpoch) return;
      setError('Không lưu được, hãy thử lại.');
    } finally {
      if (!disposed && submitEpoch === stateEpoch) {
        busy = false;
        suppressAutoClose = false;
        submitBtn.disabled = savedOk || !notesEnabledState;
        submitBtn.textContent = 'Lưu vào Ludy';
        syncKindLock();
      }
    }
  };
  form.addEventListener('submit', onFormSubmit);
  form.addEventListener('compositionstart', onCompositionStart);
  form.addEventListener('compositionend', onCompositionEnd);

  const unsubscribeState = bridge.onQuickAddState((state) => {
    if (disposed) return;
    receivedPushedState = true;
    const { scopeChanged, recoveredAccess } = applyState(state, true);
    if (!notesEnabledState) {
      openSettingsBtn.focus();
    } else if (
      scopeChanged ||
      recoveredAccess ||
      !document.activeElement ||
      document.activeElement === document.body ||
      document.activeElement === openSettingsBtn ||
      document.activeElement === cancelBtn
    ) {
      titleInput.focus();
    }
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stateEpoch += 1;
    clearPendingClose();
    if (typeof unsubscribeState === 'function') {
      unsubscribeState();
    }
    window.removeEventListener?.('keydown', onWindowKeydown);
    window.removeEventListener?.('blur', onWindowBlur);
    window.removeEventListener?.('pagehide', dispose);
    window.removeEventListener?.('beforeunload', dispose);
    document.removeEventListener?.('visibilitychange', onVisibilityChange);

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
  window.addEventListener?.('pagehide', dispose);
  window.addEventListener?.('beforeunload', dispose);

  let initPromise: Promise<QuickAddViewState | null>;
  try {
    initPromise = Promise.resolve(bridge.quickAddInit());
  } catch (err) {
    initPromise = Promise.reject(err);
  }
  void initPromise
    .then((state) => {
      if (disposed || receivedPushedState) return;
      if (!state) {
        throw new Error('EMPTY_QUICK_ADD_STATE');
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
      notesEnabledState = false;
      submitBtn.disabled = true;
      setError('Không tải được cửa sổ Lưu nhanh. Hãy đóng và mở lại cửa sổ này.');
      cancelBtn.focus?.();
    });
}

if (typeof document !== 'undefined') {
  bootQuickAddUi();
}
