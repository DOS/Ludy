// SPDX-License-Identifier: AGPL-3.0-only
// Recording indicator pill DOM controller (ludy-desktop://ui/pill.html). Always visible and unclosable while recording.

export interface PillViewPayload {
  meetingId: string;
  title: string;
  elapsedMs: number;
  warning: string | null;
  eventTitle?: string | null;
  eventDetached?: boolean;
}

export const PILL_DETACH_LABEL = 'Không phải cuộc họp này';
export const PILL_DETACHED_TEXT = 'Đã gỡ sự kiện lịch';
export const PILL_DETACH_FAILED_TEXT = 'Chưa gỡ được, thử lại';

export function formatPillClock(elapsedMs: number): string {
  const total = Math.floor(Math.max(0, elapsedMs) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

export function bootPillUi(): void {
  const bridge = (window as unknown as {
    ludyDesktopBridge?: {
      pillInit(): Promise<PillViewPayload | null>;
      pillStop(): Promise<void>;
      pillDetachEvent(): Promise<{ ok: boolean }>;
      onPillUpdate(cb: (state: PillViewPayload) => void): () => void;
    };
  }).ludyDesktopBridge;
  if (!bridge) return;

  const titleEl = document.getElementById('pill-title')!;
  const clockEl = document.getElementById('pill-clock')!;
  const warningEl = document.getElementById('pill-warning')!;
  const stopBtn = document.getElementById('pill-stop') as HTMLButtonElement;
  const eventRow = document.getElementById('pill-event')!;
  const eventTitleEl = document.getElementById('pill-event-title')!;
  const detachBtn = document.getElementById('pill-detach') as HTMLButtonElement;
  const detachStatus = document.getElementById('pill-detach-status')!;

  let detaching = false;

  const render = (state: PillViewPayload | null) => {
    if (!state) return;
    titleEl.textContent = state.title || 'Đang ghi cuộc họp';
    clockEl.textContent = formatPillClock(state.elapsedMs);
    if (state.warning) {
      warningEl.textContent = state.warning;
      warningEl.classList.remove('hidden');
    } else {
      warningEl.classList.add('hidden');
    }
    if (state.eventTitle) {
      eventRow.classList.remove('hidden');
      eventTitleEl.textContent = state.eventTitle;
      if (state.eventDetached) {
        // The old title is not shown beside "removed": it is no longer the call of this recording.
        eventTitleEl.textContent = '';
        detachBtn.classList.add('hidden');
        detachStatus.textContent = PILL_DETACHED_TEXT;
      } else {
        detachBtn.classList.remove('hidden');
        if (!detaching) detachBtn.disabled = false;
        // Keep a failure message across the elapsed-time updates until the next try.
      }
    } else {
      eventRow.classList.add('hidden');
    }
  };

  stopBtn.addEventListener('click', () => {
    stopBtn.disabled = true;
    void bridge.pillStop();
  });

  detachBtn.addEventListener('click', () => {
    if (detaching) return;
    detaching = true;
    detachBtn.disabled = true;
    detachStatus.textContent = '';
    void bridge
      .pillDetachEvent()
      .catch(() => ({ ok: false }))
      .then((res) => {
        detaching = false;
        if (res.ok) {
          detachBtn.classList.add('hidden');
          detachStatus.textContent = PILL_DETACHED_TEXT;
        } else {
          detachBtn.disabled = false;
          detachStatus.textContent = PILL_DETACH_FAILED_TEXT;
        }
      });
  });

  bridge.onPillUpdate(render);
  void bridge.pillInit().then(render);
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  bootPillUi();
}
