// SPDX-License-Identifier: AGPL-3.0-only
// Quick Add window DOM controller (ludy-desktop://ui/quick-add.html). Zero local offline persistence; sends only on explicit submit.

export interface QuickAddViewState {
  orgSlug: string | null;
  notesEnabled: boolean;
  acceleratorLabel: string;
}

interface QuickAddBridge {
  quickAddInit(): Promise<QuickAddViewState>;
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

export function bootQuickAddUi(): void {
  const bridge = (window as unknown as { ludyDesktopBridge?: QuickAddBridge }).ludyDesktopBridge;
  if (!bridge) return;

  let kind: 'note' | 'todo' = 'note';
  let busy = false;
  let notesEnabledState = false;
  let savedOk = false;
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

  const clearInvalid = () => {
    titleInput.removeAttribute?.('aria-invalid');
    bodyInput.removeAttribute?.('aria-invalid');
    tagsInput.removeAttribute?.('aria-invalid');
    dueOnInput.removeAttribute?.('aria-invalid');
    dueTimeInput.removeAttribute?.('aria-invalid');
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
      statusBox.classList.add('hidden');
    } else {
      errorBox.textContent = '';
      errorBox.classList.add('hidden');
    }
  };

  const applyState = (state: QuickAddViewState) => {
    notesEnabledState = state.notesEnabled;
    contextEl.textContent = state.orgSlug
      ? `Tổ chức: ${state.orgSlug} · Phím tắt: ${state.acceleratorLabel} · Chỉ lưu riêng tư khi bạn bấm Lưu`
      : 'Chưa đăng nhập · Mở biểu tượng Ludy trên khay hệ thống để đăng nhập';
    if (state.notesEnabled) {
      reconnectWarning.classList.add('hidden');
      submitBtn.disabled = busy;
    } else {
      reconnectWarning.classList.remove('hidden');
      submitBtn.disabled = true;
    }
  };

  const selectByArrow = (event: KeyboardEvent) => {
    if (isImeComposing(event)) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const next = kind === 'note' ? 'todo' : 'note';
      setKind(next);
      (next === 'note' ? kindNoteBtn : kindTodoBtn).focus();
    }
  };

  kindNoteBtn.addEventListener('click', () => setKind('note'));
  kindTodoBtn.addEventListener('click', () => setKind('todo'));
  kindNoteBtn.addEventListener('keydown', selectByArrow);
  kindTodoBtn.addEventListener('keydown', selectByArrow);

  titleInput.addEventListener('input', () => titleInput.removeAttribute?.('aria-invalid'));
  bodyInput.addEventListener('input', () => bodyInput.removeAttribute?.('aria-invalid'));
  tagsInput.addEventListener('input', () => tagsInput.removeAttribute?.('aria-invalid'));
  dueOnInput.addEventListener('change', () => {
    dueOnInput.removeAttribute?.('aria-invalid');
    dueTimeInput.removeAttribute?.('aria-invalid');
    if (!dueOnInput.value) dueTimeInput.value = '';
    dueTimeInput.disabled = !dueOnInput.value;
  });
  dueTimeInput.addEventListener('change', () => dueTimeInput.removeAttribute?.('aria-invalid'));
  dueTimeInput.disabled = !dueOnInput.value;

  cancelBtn.addEventListener('click', () => void bridge.quickAddClose());
  openSettingsBtn.addEventListener('click', () => void bridge.quickAddOpenSettings());

  window.addEventListener('keydown', (event) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      void bridge.quickAddClose();
    } else if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (!submitBtn.disabled) form.requestSubmit();
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !notesEnabledState) return;
    clearInvalid();
    setError(null);
    statusBox.classList.add('hidden');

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

    busy = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Đang lưu...';
    try {
      const result = await bridge.quickAddSubmit({
        kind,
        title: titleInput.value,
        body: bodyInput.value,
        tags: tagsInput.value,
        dueOn: dueOnInput.value,
        dueTime: dueTimeInput.value,
        timeZone: browserTimeZone(),
      });
      if (!result.ok) {
        const msg = result.error ?? 'Không lưu được, hãy thử lại.';
        setError(msg);
        flagFieldError(msg);
        return;
      }
      titleInput.value = '';
      bodyInput.value = '';
      tagsInput.value = '';
      dueOnInput.value = '';
      dueTimeInput.value = '';
      dueTimeInput.disabled = true;
      statusBox.textContent = kind === 'note' ? 'Đã lưu ghi chú riêng tư vào Ludy.' : 'Đã lưu việc cần làm vào Ludy.';
      statusBox.classList.remove('hidden');
      savedOk = true;
      clearPendingClose();
      closeTimer = setTimeout(() => {
        closeTimer = null;
        void bridge.quickAddClose();
      }, 1200);
    } finally {
      busy = false;
      submitBtn.disabled = savedOk || !notesEnabledState;
      submitBtn.textContent = 'Lưu vào Ludy';
    }
  });

  bridge.onQuickAddState((state) => {
    clearPendingClose();
    savedOk = false;
    applyState(state);
    if (!state.notesEnabled) {
      openSettingsBtn.focus();
    } else if (document.activeElement === document.body) {
      titleInput.focus();
    }
  });

  void bridge.quickAddInit().then((state) => {
    clearPendingClose();
    savedOk = false;
    applyState(state);
    if (state.notesEnabled) {
      titleInput.focus();
    } else {
      openSettingsBtn.focus();
    }
  });
}

if (typeof document !== 'undefined') {
  bootQuickAddUi();
}
