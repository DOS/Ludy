// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, accessibility, and bilingual i18n parity tests for the unified
// Post-Meeting Cross-App Command Center engine and UI (#11992, Slice 1).
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { activeLocale, catalog, setActiveLocale, translator } from '../src/i18n/runtime.ts';
import { describeError } from '../src/lib/errors.ts';
import {
  MEETING_HANDOFF_GROUPS,
  POST_MEETING_BATCH_ACTION_IDS,
  POST_MEETING_HUB_ANCHORS,
  POST_MEETING_REVIEW_GROUP_ORDER,
  POST_MEETING_REVIEW_ITEM_IDS,
  buildPostMeetingHubModel,
  scrollToMeetingHandoffAnchor,
  type PostMeetingHubAnchor,
  type PostMeetingHubInput,
  type PostMeetingQuickShareTab,
} from '../src/lib/meeting-post-hub.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const sheetHook = vi.hoisted(() => ({
  onOpenChange: null as ((open: boolean) => void) | null,
  lastFinalFocus: null as unknown,
}));

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
}));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': Boolean(checked),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      sheetHook.onOpenChange = onOpenChange ?? null;
      return open ? h('div', { 'data-slot': 'sheet' }, children) : null;
    },
    SheetContent: ({
      children,
      closeLabel,
      finalFocus,
      side = 'right',
      ...rest
    }: {
      children?: ReactNode;
      closeLabel: string;
      finalFocus?: unknown;
      side?: string;
      [k: string]: unknown;
    }) => {
      sheetHook.lastFinalFocus = finalFocus;
      return h(
        'section',
        { role: 'dialog', 'data-slot': 'sheet-content', 'data-side': side, 'data-close-label': closeLabel, ...rest },
        children,
        h(
          'button',
          {
            type: 'button',
            'aria-label': closeLabel,
            'data-testid': 'mock-sheet-close',
            onClick: () => sheetHook.onOpenChange?.(false),
          },
          closeLabel,
        ),
      );
    },
    SheetHeader: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('header', { 'data-slot': 'sheet-header', className }, children),
    SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('h2', { 'data-slot': 'sheet-title', className }, children),
    SheetDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('p', { 'data-slot': 'sheet-description', className }, children),
    SheetBody: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('div', { 'data-slot': 'sheet-body', className }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { PostMeetingCommandHub, PostMeetingHubTrigger } = await import('../src/components/meeting-post-hub.tsx');

function baseInput(overrides: Partial<PostMeetingHubInput> = {}): PostMeetingHubInput {
  return {
    isRecorder: true,
    isPublished: true,
    aiEnabled: false,
    cleanActionCount: 0,
    openActionCount: 0,
    totalActionCount: 0,
    hasNotesModule: false,
    savedSummaryNoteId: null,
    eligiblePersonalTodoCount: 0,
    hasDealLink: false,
    dealUpdateAvailable: false,
    dealUpdated: false,
    hasProjectPortal: false,
    portalDraftAvailable: false,
    hasNextMeeting: false,
    nextMeetingScheduled: false,
    hasPayPromise: false,
    payPromiseHandled: false,
    hasChatWebhook: false,
    canEmailFollowup: false,
    followupSent: false,
    canZaloSend: false,
    minutesLinkEnabled: false,
    minutesLinkCount: 0,
    minutesEsignEnabled: false,
    esignSent: false,
    hrAttachEnabled: false,
    hrAttached: false,
    ...overrides,
  };
}

function fullMeetingInput(overrides: Partial<PostMeetingHubInput> = {}): PostMeetingHubInput {
  return baseInput({
    isRecorder: true,
    isPublished: true,
    aiEnabled: true,
    cleanActionCount: 3,
    openActionCount: 4,
    totalActionCount: 5,
    hasNotesModule: true,
    savedSummaryNoteId: null,
    eligiblePersonalTodoCount: 2,
    hasDealLink: true,
    dealUpdateAvailable: true,
    dealUpdated: false,
    hasProjectPortal: true,
    portalDraftAvailable: true,
    hasNextMeeting: true,
    nextMeetingScheduled: false,
    hasPayPromise: true,
    payPromiseHandled: false,
    hasChatWebhook: true,
    canEmailFollowup: true,
    followupSent: false,
    canZaloSend: true,
    minutesLinkEnabled: true,
    minutesLinkCount: 0,
    minutesEsignEnabled: true,
    esignSent: false,
    hrAttachEnabled: true,
    hrAttached: false,
    ...overrides,
  });
}

function renderHtml(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
      {node}
    </IntlProvider>,
  );
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
}

function collectLeafEntries(obj: unknown, prefix = ''): Array<{ path: string; value: string }> {
  if (typeof obj === 'string') {
    return [{ path: prefix, value: obj }];
  }
  if (obj === null || typeof obj !== 'object') return [];
  const entries: Array<{ path: string; value: string }> = [];
  for (const [key, val] of Object.entries(obj)) {
    const nextPath = prefix === '' ? key : `${prefix}.${key}`;
    entries.push(...collectLeafEntries(val, nextPath));
  }
  return entries;
}

describe('buildPostMeetingHubModel pure engine (#11992)', () => {
  it('exports stable anchor, group, batch, and review item constants', () => {
    expect(POST_MEETING_HUB_ANCHORS).toEqual([
      'handoff-note',
      'handoff-deal',
      'handoff-portal',
      'handoff-next',
      'handoff-followup',
      'handoff-zalo',
      'handoff-chat',
      'handoff-link',
      'handoff-pay-promise',
      'handoff-esign',
      'handoff-hr',
    ]);
    expect(MEETING_HANDOFF_GROUPS).toEqual(['all', 'notes_tasks', 'crm_projects', 'delivery', 'governance']);
    expect(POST_MEETING_REVIEW_GROUP_ORDER).toEqual(['notes_tasks', 'crm_projects', 'delivery', 'governance']);
    expect(POST_MEETING_BATCH_ACTION_IDS).toEqual(['accept_clean_tasks', 'save_minutes_note', 'save_personal_todos']);
    expect(POST_MEETING_REVIEW_ITEM_IDS).toHaveLength(11);
  });

  it('strictly separates Tier 1 internal batch actions from Tier 2 external and cross-app channels', () => {
    const model = buildPostMeetingHubModel(fullMeetingInput());

    expect(model.batchActions.map((a) => a.id)).toEqual([
      'accept_clean_tasks',
      'save_minutes_note',
      'save_personal_todos',
    ]);
    expect(model.batchActions.map((a) => a.count)).toEqual([3, 1, 2]);
    expect(model.batchActions.every((a) => a.group === 'notes_tasks' && a.defaultSelected)).toBe(true);

    // None of the Tier 2 review items may ever appear in Tier 1.
    const batchIdSet = new Set<string>(model.batchActions.map((a) => a.id));
    for (const reviewId of POST_MEETING_REVIEW_ITEM_IDS) {
      expect(batchIdSet.has(reviewId)).toBe(false);
    }

    expect(model.reviewItems.map((i) => i.id)).toEqual([
      'open_actions',
      'deal_update',
      'portal_update',
      'next_meeting',
      'email_followup',
      'zalo_send',
      'chat_post',
      'minutes_link',
      'pay_promise',
      'minutes_esign',
      'hr_attach',
    ]);
    expect(model.reviewItems.find((i) => i.id === 'open_actions')).toMatchObject({
      status: 'attention',
      count: 1,
      group: 'notes_tasks',
    });
    expect(model.reviewItems.find((i) => i.id === 'pay_promise')?.status).toBe('attention');
    expect(model.reviewItems.find((i) => i.id === 'email_followup')?.quickShareTab).toBe('email');
    expect(model.reviewItems.find((i) => i.id === 'zalo_send')?.quickShareTab).toBe('zalo');
    expect(model.reviewItems.find((i) => i.id === 'minutes_link')?.quickShareTab).toBe('link');
  });

  it('works identically with AI turned off and marks aiAssisted=false everywhere', () => {
    const aiOff = buildPostMeetingHubModel(fullMeetingInput({ aiEnabled: false }));
    const aiOn = buildPostMeetingHubModel(fullMeetingInput({ aiEnabled: true }));

    expect(aiOff.aiEnabled).toBe(false);
    expect(aiOff.batchActions).toEqual(aiOn.batchActions);
    expect(aiOff.reviewItems.map((i) => i.id)).toEqual(aiOn.reviewItems.map((i) => i.id));
    expect(aiOff.reviewItems.every((i) => i.aiAssisted === false)).toBe(true);

    const aiAssistedOnIds = aiOn.reviewItems.filter((i) => i.aiAssisted).map((i) => i.id);
    expect(aiAssistedOnIds).toEqual(['deal_update', 'portal_update', 'email_followup', 'pay_promise']);

    // Items already done never show AI-assisted badges.
    const aiOnDone = buildPostMeetingHubModel(
      fullMeetingInput({
        aiEnabled: true,
        dealUpdated: true,
        portalUpdated: true,
        followupSent: true,
        payPromiseHandled: true,
      }),
    );
    expect(aiOnDone.reviewItems.some((i) => i.aiAssisted)).toBe(false);
  });

  it('applies context-aware progressive disclosure to hide irrelevant apps and recorder-only controls', () => {
    // Minimal meeting with no optional links or toggles enabled.
    const minimal = buildPostMeetingHubModel(baseInput());
    expect(minimal.batchActions).toEqual([]);
    expect(minimal.reviewItems).toEqual([]);
    expect(minimal.isEmpty).toBe(true);
    expect(minimal.allDone).toBe(false);
    expect(minimal.progress).toEqual({ completedCount: 0, totalCount: 0, remainingCount: 0, percent: 0 });

    // Non-recorder reader on published meeting sees only reader-safe actions (no accept_clean_tasks, no recorder sends).
    const readerModel = buildPostMeetingHubModel(
      fullMeetingInput({
        isRecorder: false,
      }),
    );
    expect(readerModel.batchActions.map((a) => a.id)).toEqual(['save_minutes_note', 'save_personal_todos']);
    expect(readerModel.reviewItems.map((i) => i.id)).toEqual(['open_actions', 'portal_update', 'minutes_esign']);
    expect(readerModel.reviewItems.find((i) => i.id === 'open_actions')?.count).toBe(4);

    // Unpublished meeting hides published-only handoffs while keeping draft-safe email followup and recorder clean tasks.
    const unpublishedModel = buildPostMeetingHubModel(
      fullMeetingInput({
        isPublished: false,
      }),
    );
    expect(unpublishedModel.batchActions.map((a) => a.id)).toEqual(['accept_clean_tasks']);
    expect(unpublishedModel.reviewItems.map((i) => i.id)).toEqual(['open_actions', 'email_followup']);

    // Items-only publish (no published meeting_result or summary text) hides save_minutes_note and minutes_link.
    const itemsOnlyPublished = buildPostMeetingHubModel(
      baseInput({
        isRecorder: true,
        isPublished: true,
        hasPublishedResult: false,
        hasPublishedSummary: false,
        hasNotesModule: true,
        eligiblePersonalTodoCount: 2,
        minutesLinkEnabled: true,
        canZaloSend: true,
      }),
    );
    expect(itemsOnlyPublished.batchActions.map((a) => a.id)).toEqual(['save_personal_todos']);
    expect(itemsOnlyPublished.reviewItems.map((i) => i.id)).toEqual(['zalo_send']);

    // Non-recorder on an unpublished meeting sees nothing (even when unpublished tasks exist).
    const unpublishedReader = buildPostMeetingHubModel(
      baseInput({
        isRecorder: false,
        isPublished: false,
        totalActionCount: 3,
        openActionCount: 0,
      }),
    );
    expect(unpublishedReader.isEmpty).toBe(true);
    expect(unpublishedReader.allDone).toBe(false);
    expect(unpublishedReader.progress).toEqual({ completedCount: 0, totalCount: 0, remainingCount: 0, percent: 0 });
  });

  it('computes progress math accurately for partial, all-done, and invalid numeric inputs', () => {
    const partial = buildPostMeetingHubModel(
      baseInput({
        isRecorder: true,
        isPublished: true,
        hasNotesModule: true,
        savedSummaryNoteId: 'note-1',
        totalActionCount: 2,
        openActionCount: 0,
        cleanActionCount: 0,
        hasDealLink: true,
        dealUpdateAvailable: true,
        dealUpdated: true,
        canEmailFollowup: true,
        followupSent: false,
        minutesLinkEnabled: true,
        minutesLinkCount: 2,
      }),
    );
    // Completed: note saved (1) + all tasks handled (1) + deal updated (1) + minutes link active (1) = 4
    // Remaining: email followup ready (1)
    expect(partial.progress).toEqual({ completedCount: 4, totalCount: 5, remainingCount: 1, percent: 80 });
    expect(partial.allDone).toBe(false);
    expect(partial.isEmpty).toBe(false);
    expect(partial.reviewItems.find((i) => i.id === 'minutes_link')?.count).toBe(2);

    const allDone = buildPostMeetingHubModel(
      baseInput({
        isRecorder: true,
        isPublished: true,
        hasNotesModule: true,
        savedSummaryNoteId: 'note-1',
        totalActionCount: 2,
        openActionCount: 0,
        hasDealLink: true,
        dealUpdated: true,
        hasProjectPortal: true,
        portalDraftAvailable: true,
        portalUpdated: true,
        canEmailFollowup: true,
        followupSent: true,
        canZaloSend: true,
        zaloSent: true,
        hasChatWebhook: true,
        chatPosted: true,
      }),
    );
    expect(allDone.progress).toEqual({ completedCount: 7, totalCount: 7, remainingCount: 0, percent: 100 });
    expect(allDone.allDone).toBe(true);
    expect(allDone.isEmpty).toBe(false);
    expect(allDone.reviewItems.find((i) => i.id === 'portal_update')?.status).toBe('done');
    expect(allDone.reviewItems.find((i) => i.id === 'zalo_send')?.status).toBe('done');
    expect(allDone.reviewItems.find((i) => i.id === 'chat_post')?.status).toBe('done');

    // Unresolved non-clean open action items must block allDone and appear as remaining work.
    const openBlocked = buildPostMeetingHubModel(
      baseInput({
        isRecorder: true,
        isPublished: true,
        hasNotesModule: true,
        savedSummaryNoteId: 'note-1',
        totalActionCount: 4,
        openActionCount: 4,
        cleanActionCount: 0,
      }),
    );
    expect(openBlocked.allDone).toBe(false);
    expect(openBlocked.progress).toEqual({ completedCount: 1, totalCount: 2, remainingCount: 1, percent: 50 });
    expect(openBlocked.reviewItems.map((i) => i.id)).toEqual(['open_actions']);
    expect(openBlocked.reviewItems[0]?.count).toBe(4);

    // Defensive handling for negative / NaN counts.
    const defensive = buildPostMeetingHubModel(
      baseInput({
        cleanActionCount: Number.NaN,
        eligiblePersonalTodoCount: -5,
        minutesLinkEnabled: true,
        minutesLinkCount: -2,
        hasNotesModule: true,
      }),
    );
    expect(defensive.batchActions.map((a) => a.id)).toEqual(['save_minutes_note']);
    expect(defensive.reviewItems.find((i) => i.id === 'minutes_link')?.status).toBe('ready');
    expect(defensive.reviewItems.find((i) => i.id === 'minutes_link')?.count).toBeUndefined();
  });
});

describe('scrollToMeetingHandoffAnchor (#11992)', () => {
  const dom = createScopedDomHarness();

  afterEach(async () => {
    vi.useRealTimers();
    await dom.teardownScopedDom();
  });

  it('returns false safely in SSR environments without document', () => {
    expect(scrollToMeetingHandoffAnchor('handoff-deal')).toBe(false);
  });

  it('scrolls respecting prefers-reduced-motion, highlights for 1800ms, and focuses first focusable or heading', () => {
    vi.useFakeTimers();
    dom.installScopedDom();

    const doc = globalThis.document as unknown as {
      body: FakeDomNode;
      activeElement: unknown;
      getElementById: (id: string) => FakeDomNode | null;
    };
    const scrollCalls: Array<{ behavior?: string; block?: string }> = [];

    const dealSection = new FakeDomNode(1, 'section');
    dealSection.id = 'handoff-deal';
    (dealSection as unknown as { scrollIntoView: (opts: { behavior?: string; block?: string }) => void }).scrollIntoView = (opts) => {
      scrollCalls.push(opts);
    };
    const hiddenInput = new FakeDomNode(1, 'input');
    hiddenInput.setAttribute('type', 'hidden');
    const dealButton = new FakeDomNode(1, 'button');
    dealSection.appendChild(hiddenInput);
    dealSection.appendChild(dealButton);
    doc.body.appendChild(dealSection);

    const hrSection = new FakeDomNode(1, 'section');
    hrSection.id = 'handoff-hr';
    (hrSection as unknown as { scrollIntoView: (opts: { behavior?: string; block?: string }) => void }).scrollIntoView = (opts) => {
      scrollCalls.push(opts);
    };
    const hrHeading = new FakeDomNode(1, 'h3');
    hrSection.appendChild(hrHeading);
    doc.body.appendChild(hrSection);

    doc.getElementById = (id: string) => {
      if (id === 'handoff-deal') return dealSection;
      if (id === 'handoff-hr') return hrSection;
      return null;
    };

    (globalThis.window as unknown as { matchMedia: (q: string) => { matches: boolean } }).matchMedia = () => ({
      matches: false,
    });

    expect(scrollToMeetingHandoffAnchor('handoff-portal')).toBe(false);
    expect(scrollToMeetingHandoffAnchor('handoff-deal')).toBe(true);
    expect(scrollCalls[0]).toEqual({ behavior: 'smooth', block: 'center' });
    expect(dealSection.getAttribute('data-hub-highlight')).toBe('true');
    expect(doc.activeElement).toBe(dealButton);

    vi.advanceTimersByTime(1800);
    expect(dealSection.getAttribute('data-hub-highlight')).toBeNull();

    // Reduced-motion uses behavior='auto' and focuses heading with tabIndex=-1 when no focusable button exists.
    (globalThis.window as unknown as { matchMedia: (q: string) => { matches: boolean } }).matchMedia = () => ({
      matches: true,
    });
    expect(scrollToMeetingHandoffAnchor('handoff-hr')).toBe(true);
    expect(scrollCalls[1]).toEqual({ behavior: 'auto', block: 'center' });
    expect(hrHeading.tabIndex).toBe(-1);
    expect(hrHeading.getAttribute('tabindex')).toBe('-1');
    expect(doc.activeElement).toBe(hrHeading);
  });
});

describe('<PostMeetingCommandHub /> and <PostMeetingHubTrigger /> (#11992)', () => {
  const dom = createScopedDomHarness();
  let body: FakeDomNode;

  beforeEach(() => {
    setActiveLocale('vi');
    sheetHook.onOpenChange = null;
    sheetHook.lastFinalFocus = null;
    body = dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await dom.teardownScopedDom();
  });

  function mountContainer(): { container: FakeDomNode; root: ReturnType<typeof createRoot> } {
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    dom.setMountedRoot(root);
    return { container, root };
  }

  it('renders calm AI-off copy, progress pill, empty/all-done states, and never renders coworker chat buttons', () => {
    const aiOffHtml = renderHtml(<PostMeetingCommandHub input={fullMeetingInput({ aiEnabled: false })} />, 'vi');
    expect(aiOffHtml).toContain('data-testid="post-meeting-command-hub"');
    expect(aiOffHtml).toContain(viMessages.meetings.postHub.subtitleAiOff);
    expect(aiOffHtml).toContain('data-testid="post-hub-progress"');
    expect(aiOffHtml).not.toContain('data-testid="post-hub-ai-deal_update"');
    // Vy single Q&A rule: zero "Hỏi <coworker>" buttons.
    expect(aiOffHtml).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/u);

    const emptyHtml = renderHtml(<PostMeetingCommandHub input={baseInput()} />, 'vi');
    expect(emptyHtml).toContain('data-testid="post-hub-empty"');
    expect(emptyHtml).toContain(viMessages.meetings.postHub.empty);
    expect(emptyHtml).not.toContain('data-testid="post-hub-tier1"');

    const allDoneHtml = renderHtml(
      <PostMeetingCommandHub
        input={baseInput({
          hasNotesModule: true,
          savedSummaryNoteId: 'note-1',
          canEmailFollowup: true,
          followupSent: true,
          minutesLinkEnabled: true,
          minutesLinkCount: 2,
        })}
      />,
      'en',
    );
    expect(allDoneHtml).toContain('data-testid="post-hub-all-done"');
    expect(allDoneHtml).toContain(enMessages.meetings.postHub.allDone);
    expect(allDoneHtml).toContain('3/3 done');
    // Completed channels (such as active external share links) remain accessible beneath the all-done banner.
    expect(allDoneHtml).toContain('data-testid="post-hub-review-minutes_link"');
    expect(allDoneHtml).toContain('2 active links right now.');
  });

  it('supports selective checkbox toggling, sequential batch execution, and partial-failure resilience', async () => {
    const { container, root } = mountContainer();
    const callOrder: string[] = [];

    const onAcceptCleanTasks = vi.fn(async () => {
      callOrder.push('accept_clean_tasks');
    });
    const onSaveMinutesNote = vi.fn(async () => {
      callOrder.push('save_minutes_note');
      throw new Error('Notes storage temporarily busy');
    });
    const onSavePersonalTodos = vi.fn(async (opts: { excludeCleanAccepted: boolean }) => {
      callOrder.push(`save_personal_todos:${opts.excludeCleanAccepted ? 'exclude' : 'all'}`);
    });

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi') as never}>
          <PostMeetingCommandHub
            input={fullMeetingInput()}
            onAcceptCleanTasks={onAcceptCleanTasks}
            onSaveMinutesNote={onSaveMinutesNote}
            onSavePersonalTodos={onSavePersonalTodos}
          />
        </IntlProvider>,
      );
    });

    const checkTasks = container.querySelector('[data-testid="post-hub-batch-check-accept_clean_tasks"]');
    const checkNote = container.querySelector('[data-testid="post-hub-batch-check-save_minutes_note"]');
    const checkTodos = container.querySelector('[data-testid="post-hub-batch-check-save_personal_todos"]');
    const runBtn = container.querySelector('[data-testid="post-hub-batch-run"]');

    expect(checkTasks?.getAttribute('aria-checked')).toBe('true');
    expect(checkNote?.getAttribute('aria-checked')).toBe('true');
    expect(checkTodos?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-testid="post-hub-selected-count"]')?.textContent).toContain('3');

    // Uncheck personal to-dos, verify count drops to 2.
    await act(async () => {
      clickNode(checkTodos);
    });
    expect(checkTodos?.getAttribute('aria-checked')).toBe('false');
    expect(container.querySelector('[data-testid="post-hub-selected-count"]')?.textContent).toContain('2');

    // Re-check personal to-dos so all 3 run and test partial failure in the middle.
    await act(async () => {
      clickNode(checkTodos);
    });
    expect(checkTodos?.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      clickNode(runBtn);
      await flushMicrotasks();
    });

    expect(callOrder).toEqual(['accept_clean_tasks', 'save_minutes_note', 'save_personal_todos:exclude']);
    expect(onAcceptCleanTasks).toHaveBeenCalledTimes(1);
    expect(onSaveMinutesNote).toHaveBeenCalledTimes(1);
    expect(onSavePersonalTodos).toHaveBeenCalledTimes(1);

    const statusRegion = container.querySelector('[data-testid="post-hub-batch-status"]');
    expect(statusRegion?.getAttribute('aria-live')).toBe('polite');
    expect(statusRegion?.getAttribute('role')).toBe('status');

    const tasksOutcome = container.querySelector('[data-testid="post-hub-outcome-accept_clean_tasks"]');
    const noteOutcome = container.querySelector('[data-testid="post-hub-outcome-save_minutes_note"]');
    const todosOutcome = container.querySelector('[data-testid="post-hub-outcome-save_personal_todos"]');
    expect(tasksOutcome?.getAttribute('data-status')).toBe('ok');
    expect(noteOutcome?.getAttribute('data-status')).toBe('error');
    expect(noteOutcome?.textContent).toContain('Notes storage temporarily busy');
    expect(todosOutcome?.getAttribute('data-status')).toBe('ok');

    // Unchecking all 3 disables the batch run button.
    await act(async () => {
      clickNode(checkTasks);
      clickNode(checkNote);
      clickNode(checkTodos);
    });
    expect(runBtn?.disabled).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it('prevents clean-item overlap conflicts and keeps approved scope fixed even when accept_clean_tasks fails', async () => {
    setActiveLocale('en');
    const { container, root } = mountContainer();
    const calls: string[] = [];

    const onAcceptCleanTasks = vi.fn(async () => {
      calls.push('accept_clean_tasks');
      throw { code: 'FORBIDDEN', message: 'Không có quyền thực hiện' };
    });
    const onSaveMinutesNote = vi.fn(async () => {
      calls.push('save_minutes_note');
      throw new TypeError('Failed to fetch');
    });
    const onSavePersonalTodos = vi.fn(async (opts: { excludeCleanAccepted: boolean }) => {
      calls.push(`save_personal_todos:${opts.excludeCleanAccepted ? 'exclude' : 'all'}`);
    });

    await act(async () => {
      root.render(
        <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en') as never}>
          <PostMeetingCommandHub
            input={baseInput({
              isRecorder: true,
              isPublished: true,
              hasNotesModule: true,
              savedSummaryNoteId: null,
              cleanActionCount: 2,
              openActionCount: 3,
              totalActionCount: 3,
              eligiblePersonalTodoCount: 3,
              cleanPersonalTodoOverlapCount: 2,
            })}
            onAcceptCleanTasks={onAcceptCleanTasks}
            onSaveMinutesNote={onSaveMinutesNote}
            onSavePersonalTodos={onSavePersonalTodos}
          />
        </IntlProvider>,
      );
    });

    // With accept_clean_tasks checked, save_personal_todos previews only the 1 non-overlapping item.
    const todosItem = container.querySelector('[data-testid="post-hub-batch-item-save_personal_todos"]');
    expect(todosItem?.textContent).toContain('Save 1 personal to-do to My Work');

    // Run batch while accept_clean_tasks fails with a coded kernel error and save_minutes_note hits a network failure.
    const runBtn = container.querySelector('[data-testid="post-hub-batch-run"]');
    await act(async () => {
      clickNode(runBtn);
      await flushMicrotasks();
    });

    // Approved scope stays fixed at click time: save_personal_todos still receives excludeCleanAccepted=true and count=1.
    expect(calls).toEqual(['accept_clean_tasks', 'save_minutes_note', 'save_personal_todos:exclude']);
    const todosOutcome = container.querySelector('[data-testid="post-hub-outcome-save_personal_todos"]');
    expect(todosOutcome?.getAttribute('data-status')).toBe('ok');
    expect(todosOutcome?.textContent).toContain('Save 1 personal to-do to My Work');

    // Coded kernel error renders the English translation (never raw Vietnamese kernel text).
    const tasksOutcome = container.querySelector('[data-testid="post-hub-outcome-accept_clean_tasks"]');
    expect(tasksOutcome?.getAttribute('data-status')).toBe('error');
    expect(tasksOutcome?.textContent).toContain(enMessages.kernelErrors.codes.FORBIDDEN);
    expect(tasksOutcome?.textContent).not.toContain('Không có quyền thực hiện');

    // Network failure renders the localized network error message (never raw browser "Failed to fetch").
    const noteOutcome = container.querySelector('[data-testid="post-hub-outcome-save_minutes_note"]');
    expect(noteOutcome?.getAttribute('data-status')).toBe('error');
    expect(noteOutcome?.textContent).toContain(enMessages.common.networkError);
    expect(noteOutcome?.textContent).not.toContain('Failed to fetch');

    // Unchecking accept_clean_tasks restores all 3 personal to-dos and passes excludeCleanAccepted=false.
    calls.length = 0;
    const checkTasks = container.querySelector('[data-testid="post-hub-batch-check-accept_clean_tasks"]');
    const checkNote = container.querySelector('[data-testid="post-hub-batch-check-save_minutes_note"]');
    await act(async () => {
      clickNode(checkTasks);
      clickNode(checkNote);
    });
    expect(todosItem?.textContent).toContain('Save 3 personal to-dos to My Work');

    await act(async () => {
      clickNode(runBtn);
      await flushMicrotasks();
    });
    expect(calls).toEqual(['save_personal_todos:all']);

    await act(async () => {
      root.unmount();
    });
  });

  it('invokes quick-share tab and anchor-jump callbacks with accessible 44px controls', async () => {
    const { container, root } = mountContainer();
    const jumped: PostMeetingHubAnchor[] = [];
    const openedShare: PostMeetingQuickShareTab[] = [];

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi') as never}>
          <PostMeetingCommandHub
            input={fullMeetingInput()}
            onJumpToAnchor={(anchor) => jumped.push(anchor)}
            onOpenQuickShare={(tab) => openedShare.push(tab)}
          />
        </IntlProvider>,
      );
    });

    const emailBtn = container.querySelector('[data-testid="post-hub-action-email_followup"]');
    const dealBtn = container.querySelector('[data-testid="post-hub-action-deal_update"]');
    const payBtn = container.querySelector('[data-testid="post-hub-action-pay_promise"]');

    expect(emailBtn?.className).toContain('min-h-[44px]');
    expect(dealBtn?.getAttribute('aria-label')).toContain(viMessages.meetings.postHub.items.deal_update.title);
    expect(payBtn?.getAttribute('aria-label')).toContain(viMessages.meetings.postHub.items.pay_promise.title);

    await act(async () => {
      clickNode(emailBtn);
      clickNode(dealBtn);
      clickNode(payBtn);
    });

    expect(openedShare).toEqual(['email']);
    expect(jumped).toEqual(['handoff-deal', 'handoff-pay-promise']);

    await act(async () => {
      root.unmount();
    });
  });

  it('opens and closes PostMeetingHubTrigger sheet with accurate pending badge count', async () => {
    const { container, root } = mountContainer();
    const jumped: PostMeetingHubAnchor[] = [];

    const input = baseInput({
      isRecorder: true,
      isPublished: true,
      cleanActionCount: 2,
      hasDealLink: true,
      dealUpdateAvailable: true,
    });

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi') as never}>
          <PostMeetingHubTrigger input={input} onJumpToAnchor={(anchor) => jumped.push(anchor)} />
        </IntlProvider>,
      );
    });

    const trigger = container.querySelector('[data-testid="post-meeting-hub-trigger"]');
    const badge = container.querySelector('[data-testid="post-meeting-hub-badge"]');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(badge?.textContent).toBe('2');
    expect(container.querySelector('[data-testid="post-meeting-hub-sheet"]')).toBeNull();

    // Click trigger to open sheet.
    await act(async () => {
      clickNode(trigger);
    });
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-testid="post-meeting-hub-sheet"]')).not.toBeNull();

    // Clicking a Tier 2 review action jumps to the anchor and auto-closes the sheet without stealing focus back.
    const dealBtn = container.querySelector('[data-testid="post-hub-action-deal_update"]');
    await act(async () => {
      clickNode(dealBtn);
    });
    expect(jumped).toEqual(['handoff-deal']);
    expect(container.querySelector('[data-testid="post-meeting-hub-sheet"]')).toBeNull();
    expect(typeof sheetHook.lastFinalFocus).toBe('function');
    expect((sheetHook.lastFinalFocus as () => unknown)()).toBe(false);

    // Reopen and close via Sheet close button (restores focus to trigger).
    await act(async () => {
      clickNode(trigger);
    });
    expect(container.querySelector('[data-testid="post-meeting-hub-sheet"]')).not.toBeNull();
    expect((sheetHook.lastFinalFocus as () => unknown)()).toBe(trigger);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-sheet-close"]'));
    });
    expect(container.querySelector('[data-testid="post-meeting-hub-sheet"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});

describe('meetings.postHub and groups i18n parity and em-dash hygiene (#11992)', () => {
  it('maintains exact key parity between vi.ts and en.ts with zero em dashes', () => {
    const namespaces = [
      { name: 'meetings.postHub', vi: viMessages.meetings.postHub, en: enMessages.meetings.postHub },
      { name: 'meetings.results.groups', vi: viMessages.meetings.results.groups, en: enMessages.meetings.results.groups },
      { name: 'meetings.followup.groups', vi: viMessages.meetings.followup.groups, en: enMessages.meetings.followup.groups },
    ] as const;

    for (const ns of namespaces) {
      const viEntries = collectLeafEntries(ns.vi);
      const enEntries = collectLeafEntries(ns.en);

      expect(viEntries.length, `${ns.name} should have keys`).toBeGreaterThan(0);
      expect(enEntries.map((e) => e.path)).toEqual(viEntries.map((e) => e.path));

      for (const entry of [...viEntries, ...enEntries]) {
        expect(entry.value.trim(), `${ns.name}.${entry.path} must be non-empty`).not.toBe('');
        expect(entry.value, `${ns.name}.${entry.path} must not contain em dash`).not.toContain('\u2014');
      }
    }
  });
});
