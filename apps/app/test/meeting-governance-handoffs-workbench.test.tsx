// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, and accessibility tests for the Meetings Governance & Handoffs Workbench (#9883):
//   - Pre-call contact facts isolation, Copy Brief (AI-off), live char counter, Ctrl/Cmd+Enter save
//   - HR PDPL attach cross-meeting reset, diacritic-insensitive search, Copy PDPL notice, detach lock
//   - Minutes eSign handoff cross-meeting/revision isolation, stale notice, signer readiness summary
//   - Owner personal-data deletion error recovery, StepUpPrompt row-switch reset, Previous/Page N/emptied-page,
//     and metadata-only visibility filter pills (zero extra ownerList RPCs, zero title/text leakage)
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SIGN_MAX_SIGNERS,
  type MeetingBriefDraftListOutput,
  type MeetingFactsContact,
  type MeetingFactsOutput,
  type MeetingOwnerList,
  type MeetingResults,
  type MeetingsHrLinksResult,
  type SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import { HR_MINUTES_COPY_NOTICE } from '@ludy/meeting-recorder';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  CONTACT_BRIEF_DRAFT_MAX_CHARS,
  buildContactBriefCopyText,
  copyPlainText,
  countCodePoints,
  countOwnerDeletionVisibility,
  execPlainTextCopyFallback,
  filterHrAttachTargets,
  filterOwnerDeletionItems,
  getContactBriefCharBudget,
  getOwnerDeletionPageNumber,
  isOwnerDeletionEmptiedLaterPage,
  isSaveShortcutKey,
  popOwnerDeletionPage,
  readInstalledModulesSafe,
  summarizeInternalMeetingSigners,
} from '../src/lib/meeting-governance-handoffs-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '01900000-0000-7000-8000-000000000101';
const MEETING_B = '01900000-0000-7000-8000-000000000102';
const PARTY_SHARED = '01900000-0000-7000-8000-000000000201';
const USER_RECORDER = '01900000-0000-7000-8000-000000000301';
const USER_ATTENDEE = '01900000-0000-7000-8000-000000000302';
const USER_NOMAIL = '01900000-0000-7000-8000-000000000303';
const COPY_ID_1 = '01900000-0000-7000-8000-000000000401';
const ENVELOPE_ID = '01900000-0000-7000-8000-000000000501';
const SEALED_FILE_ID = '01900000-0000-7000-8000-000000000601';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['kernel', 'crm', 'finance', 'meetings', 'hr', 'sign'] as string[],
  throwOnModules: false,
  currentOrg: 'acme' as string | null,
  toasts: [] as Array<{ message: string; tone?: string }>,
  rpcCalls: [] as Array<{ route: string; input: unknown }>,
  ownerListCalls: 0,
  ownerPages: {} as Record<string, MeetingOwnerList>,
  saveDraftCalls: [] as Array<{ targetId: string; body: string }>,
  saveDraftError: null as Error | null,
  attachError: null as unknown,
  detachDeferred: null as { resolve: (v: unknown) => void; reject: (e: unknown) => void } | null,
  detachCalls: 0,
  ownerDeleteError: null as unknown,
  ownerDeleteCalls: [] as string[],
  stepUpMounts: 0,
  handoffError: null as Error | null,
  downloadDeferred: null as { resolve: (b: Blob) => void; reject: (e: unknown) => void } | null,
  downloadError: null as Error | null,
  navigated: [] as unknown[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => {
    if (state.throwOnModules) throw new Error('config not ready');
    return { modules: state.modules };
  },
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    state.toasts.push({ message, ...(tone ? { tone } : {}) });
  },
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: state.currentOrg ?? 'acme' }),
    useNavigate: () => (opts: unknown) => {
      state.navigated.push(opts);
    },
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> }) => {
      const href = to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '');
      return h('a', { href, ...(rest as object) }, children);
    },
  };
});

vi.mock('../src/components/two-factor.tsx', async () => {
  const { createElement: h, useEffect } = await import('react');
  return {
    StepUpPrompt: ({ action, onVerified, onCancel }: { action: string; onVerified: () => void; onCancel?: () => void }) => {
      useEffect(() => {
        state.stepUpMounts += 1;
      }, []);
      return h(
        'div',
        { 'data-testid': 'mock-step-up-prompt', 'data-action': action },
        h('button', { type: 'button', 'data-testid': 'mock-step-up-verify', onClick: onVerified }, 'Verify'),
        onCancel
          ? h('button', { type: 'button', 'data-testid': 'mock-step-up-cancel', onClick: onCancel }, 'Cancel')
          : null,
      );
    },
  };
});

vi.mock('../src/components/confirm-dialog.tsx', async () => {
  const { cloneElement, createElement: h, useState } = await import('react');
  return {
    ConfirmDialog: ({
      render,
      children,
      disabled,
      open,
      onOpenChange,
      confirm,
      onConfirm,
    }: {
      render?: ReactElement<Record<string, unknown>>;
      children?: ReactNode;
      disabled?: boolean;
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      confirm: string;
      onConfirm: () => void;
    }) => {
      const [localOpen, setLocalOpen] = useState(false);
      const isOpen = open ?? localOpen;
      const setOpen = (next: boolean) => {
        if (onOpenChange) onOpenChange(next);
        else setLocalOpen(next);
      };
      return h(
        'div',
        { 'data-testid': 'mock-confirm-wrapper' },
        render
          ? cloneElement(
              render,
              {
                disabled: Boolean(disabled || (render.props as { disabled?: boolean }).disabled),
                onClick: () => {
                  if (!disabled) setOpen(true);
                },
              },
              children,
            )
          : null,
        isOpen
          ? h(
              'div',
              { role: 'dialog', 'data-testid': 'mock-confirm-dialog' },
              h(
                'button',
                {
                  type: 'button',
                  'data-testid': 'mock-confirm-accept',
                  onClick: () => {
                    onConfirm();
                    setOpen(false);
                  },
                },
                confirm,
              ),
            )
          : null,
      );
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  state.qc = qc;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                state.rpcCalls.push({ route, input: opts?.input });
                if (route === 'meetings.ownerList') {
                  state.ownerListCalls += 1;
                  const cursorId = (opts?.input as { afterId?: string } | undefined)?.afterId ?? 'first';
                  return state.ownerPages[cursorId] ?? { items: [], next: null };
                }
                if (route === 'meetings.minutesHr.list') {
                  return { enabled: true, legalSignOffReady: true, items: [] };
                }
                if (route === 'meetings.briefDraft.list') {
                  return { drafts: [] };
                }
                if (route === 'hr.recruiting.candidates.list' || route === 'hr.payroll.employees.list') {
                  return [];
                }
                return {};
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            state.rpcCalls.push({ route, input });
            if (route === 'meetings.briefDraft.save') {
              const targetId = String(input?.targetId ?? MEETING_A);
              const body = String(input?.body ?? '');
              state.saveDraftCalls.push({ targetId, body });
              if (state.saveDraftError) throw state.saveDraftError;
              return {
                draft: {
                  id: `draft-${targetId}`,
                  partyId: String(input?.partyId ?? PARTY_SHARED),
                  targetKind: 'meeting',
                  targetId,
                  body,
                  updatedAt: '2026-12-18T10:00:00.000Z',
                },
              };
            }
            if (route === 'meetings.minutesHr.attach') {
              if (state.attachError) throw state.attachError;
              return { replaced: false, copyId: COPY_ID_1 };
            }
            if (route === 'meetings.minutesHr.detach') {
              state.detachCalls += 1;
              if (state.detachDeferred) {
                return new Promise((resolve, reject) => {
                  state.detachDeferred = { resolve, reject };
                });
              }
              return { detached: true };
            }
            if (route === 'meetings.ownerDelete') {
              const meetingId = String(input?.meetingId ?? '');
              state.ownerDeleteCalls.push(meetingId);
              if (state.ownerDeleteError) throw state.ownerDeleteError;
              return { deleted: true };
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });

  const makeRpcClient = () => ({
    sign: {
      envelope: {
        create: async () => {
          if (state.handoffError) throw state.handoffError;
          return { envelopeId: ENVELOPE_ID, status: 'draft', inspectStatus: 'pending', version: 1 };
        },
      },
      signer: {
        add: async () => ({ envelopeId: ENVELOPE_ID, signerId: 's-1', routingOrder: 1, status: 'waiting', version: 2 }),
      },
    },
    meetings: {
      followup: {
        draft: async () => ({ recipients: [] }),
      },
    },
  });

  return {
    orpc: node([]),
    client: makeRpcClient(),
    clientForOrg: () => makeRpcClient(),
    getCurrentOrg: () => state.currentOrg,
    queryClient: qc,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    isStepUpRequired: (err: unknown) =>
      Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'STEP_UP_REQUIRED'),
    uploadFiles: async () => {
      if (state.handoffError) throw state.handoffError;
      return { files: [{ fileId: '01900000-0000-7000-8000-000000000999' }] };
    },
    fetchFile: async () => {
      if (state.downloadError) throw state.downloadError;
      if (state.downloadDeferred) {
        return new Promise<Blob>((resolve, reject) => {
          state.downloadDeferred = { resolve, reject };
        });
      }
      return new Blob(['%PDF-1.4 sealed'], { type: 'application/pdf' });
    },
  };
});

// Bootstrap scoped DOM with oninput/onchange before loading react-dom/client so React 19 tracks input changes.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { setOrgModules } = await import('../src/lib/org-modules.ts');
const { ContactMeetingFacts } = await import('../src/components/contact-meeting-facts.tsx');
const { MeetingHrAttachPanel } = await import('../src/components/meeting-hr-attach.tsx');
const { MeetingMinutesSignHandoff, resolveMeetingMinutesSigners } = await import(
  '../src/components/meeting-minutes-sign-handoff.tsx'
);
const { MeetingOwnerDeletion } = await import('../src/components/meeting-owner-deletion.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function contactFixture(name = 'Công ty Hoa Mai'): MeetingFactsContact {
  return {
    partyId: PARTY_SHARED,
    contactName: name,
    deals: [{ dealId: 'd-1', title: 'Gói tư vấn thuế', stage: 'Báo giá', amount: '25000000', expectedClose: '2026-12-31' }],
    latestQuote: null,
    invoices: null,
    messages: ['Chị cần báo giá tuần này'],
    websiteUrl: 'https://hoamai.test',
  };
}

function factsFor(targetId: string, name = 'Công ty Hoa Mai'): MeetingFactsOutput {
  return {
    targetKind: 'meeting',
    targetId,
    wordsAllowed: true,
    contacts: [contactFixture(name)],
  };
}

function sharedResultsFor(meetingId: string, summary = 'Chốt phạm vi triển khai.'): MeetingResults {
  return {
    meetingId,
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    isRecorder: true,
    draft: null,
    published: {
      id: `pub-${meetingId}`,
      feature: 'manual',
      stage: 'published',
      summary,
      decisions: ['Ký biên bản nghiệm thu'],
      tainted: false,
    },
    items: [],
  };
}

function flattenStrings(node: unknown, prefix = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[prefix, node]];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
    flattenStrings(v, prefix ? `${prefix}.${k}` : k),
  );
}

describe('meeting-governance-handoffs-workbench pure helpers (#9883)', () => {
  it('computes Unicode code-point draft budgets, copy fallback text, save shortcuts, and safe module reads', () => {
    expect(countCodePoints('Xin chào 👋')).toBe(10);
    const normal = getContactBriefCharBudget('abc', 100);
    expect(normal).toEqual({ used: 3, max: 100, remaining: 97, nearLimit: false, atLimit: false });
    const near = getContactBriefCharBudget('a'.repeat(90), 100);
    expect(near.nearLimit).toBe(true);
    expect(near.atLimit).toBe(false);
    const full = getContactBriefCharBudget('a'.repeat(105), 100);
    expect(full.atLimit).toBe(true);
    expect(full.remaining).toBe(0);

    expect(buildContactBriefCopyText('   ', '  Built brief  ')).toBe('Built brief');
    expect(buildContactBriefCopyText('  Edited draft  ', 'Built brief')).toBe('Edited draft');

    expect(isSaveShortcutKey({ key: 'Enter', ctrlKey: true, metaKey: false, altKey: false })).toBe(true);
    expect(isSaveShortcutKey({ key: 'Enter', ctrlKey: false, metaKey: true, altKey: false })).toBe(true);
    expect(isSaveShortcutKey({ key: 'Enter', ctrlKey: false, metaKey: false, altKey: false })).toBe(false);
    expect(isSaveShortcutKey({ key: 'Enter', ctrlKey: true, metaKey: false, altKey: true })).toBe(false);

    expect(readInstalledModulesSafe(() => ['crm', 'meetings'])).toEqual(['crm', 'meetings']);
    expect(
      readInstalledModulesSafe(() => {
        throw new Error('boom');
      }),
    ).toEqual([]);
  });

  it('filters HR targets diacritic-insensitively including Vietnamese đ/Đ', () => {
    const targets = [
      { id: 'c1', name: 'Nguyễn Thị Mai', label: 'Nguyễn Thị Mai (Kế toán trưởng)' },
      { id: 'c2', name: 'Đặng Quốc Bảo', label: 'Đặng Quốc Bảo (Kỹ sư phần mềm)' },
      { id: 'c3', name: 'Trần Minh Anh', label: 'Trần Minh Anh (Kinh doanh)' },
    ];
    expect(filterHrAttachTargets(targets, '')).toHaveLength(3);
    expect(filterHrAttachTargets(targets, 'nguyen mai').map((t) => t.id)).toEqual(['c1']);
    expect(filterHrAttachTargets(targets, 'ke toan').map((t) => t.id)).toEqual(['c1']);
    expect(filterHrAttachTargets(targets, 'dang bao').map((t) => t.id)).toEqual(['c2']);
    expect(filterHrAttachTargets(targets, 'khong ton tai')).toEqual([]);
  });

  it('summarizes internal eSign signers deterministically with deduplication and cap enforcement', () => {
    const readiness = summarizeInternalMeetingSigners({
      meeting: {
        recorderUserId: USER_RECORDER,
        readers: [USER_RECORDER, USER_ATTENDEE, USER_NOMAIL, 'u-dup-email'],
      },
      orgMembers: [
        { userId: USER_RECORDER, displayName: 'Bảo', email: 'bao@example.com' },
        { userId: USER_ATTENDEE, displayName: 'Ánh', email: 'anh@example.com' },
        { userId: USER_NOMAIL, displayName: 'Huy', email: '' },
        { userId: 'u-dup-email', displayName: 'Ánh 2', email: 'ANH@EXAMPLE.COM' },
      ],
    });
    expect(readiness).toEqual({ total: 3, withEmail: 2, linkOnly: 1, capped: false });

    const capped = summarizeInternalMeetingSigners(
      {
        meeting: { recorderUserId: USER_RECORDER, readers: [USER_ATTENDEE, USER_NOMAIL] },
        orgMembers: [
          { userId: USER_RECORDER, displayName: 'Bảo', email: 'bao@example.com' },
          { userId: USER_ATTENDEE, displayName: 'Ánh', email: 'anh@example.com' },
          { userId: USER_NOMAIL, displayName: 'Huy', email: '' },
        ],
      },
      2,
    );
    expect(capped).toEqual({ total: 2, withEmail: 2, linkOnly: 0, capped: true });
  });

  it('filters owner deletion metadata rows and computes page helpers cleanly', () => {
    const rows = [
      { id: '1', visibility: 'attendees' as const },
      { id: '2', visibility: 'org' as const },
      { id: '3', visibility: 'attendees' as const },
    ];
    expect(countOwnerDeletionVisibility(rows)).toEqual({ all: 3, attendees: 2, org: 1 });
    expect(filterOwnerDeletionItems(rows, 'all')).toHaveLength(3);
    expect(filterOwnerDeletionItems(rows, 'attendees').map((r) => r.id)).toEqual(['1', '3']);
    expect(filterOwnerDeletionItems(rows, 'org').map((r) => r.id)).toEqual(['2']);
    expect(getOwnerDeletionPageNumber([])).toBe(1);
    expect(getOwnerDeletionPageNumber(['c1', 'c2'])).toBe(3);
    expect(popOwnerDeletionPage(['c1', 'c2'])).toEqual(['c1']);
    expect(popOwnerDeletionPage([])).toEqual([]);
    expect(isOwnerDeletionEmptiedLaterPage([], 0)).toBe(false);
    expect(isOwnerDeletionEmptiedLaterPage(['c1'], 0)).toBe(true);
    expect(isOwnerDeletionEmptiedLaterPage(['c1'], 1)).toBe(false);
  });

  it('keeps en/vi workbench i18n parity with zero em dashes, zero forbidden terms, and concise Vietnamese copy', () => {
    const pairs: Array<[string, unknown, unknown]> = [
      ['meetings.briefFacts.workbench', en.meetings.briefFacts.workbench, viMessages.meetings.briefFacts.workbench],
      ['meetings.hrAttach.workbench', en.meetings.hrAttach.workbench, viMessages.meetings.hrAttach.workbench],
      ['meetings.sign.workbench', en.meetings.sign.workbench, viMessages.meetings.sign.workbench],
      ['personalData.meetingDeletion.workbench', en.personalData.meetingDeletion.workbench, viMessages.personalData.meetingDeletion.workbench],
    ];
    for (const [scope, enObj, viObj] of pairs) {
      const enEntries = flattenStrings(enObj);
      const viEntries = flattenStrings(viObj);
      expect(enEntries.map(([k]) => k).sort(), scope).toEqual(viEntries.map(([k]) => k).sort());
      for (const [k, text] of [...enEntries, ...viEntries]) {
        expect(text, `${scope}.${k}`).not.toMatch(/[\u2013\u2014]/);
        expect(text, `${scope}.${k}`).not.toMatch(/assistant|trợ lý|\bCrove\b|\bludy-|\{(?:gm|finance|sales|marketing|system)\}/i);
      }
      for (const [k, text] of viEntries) {
        expect(text.length, `vi ${scope}.${k}`).toBeLessThanOrEqual(140);
      }
    }
  });

  it('copies plain text via navigator.clipboard and falls back cleanly to execCommand when denied', async () => {
    const copied: string[] = [];
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (txt: string) => {
          copied.push(txt);
        },
      },
    });
    expect(await copyPlainText('Hello brief')).toBe(true);
    expect(copied).toEqual(['Hello brief']);
    expect(await copyPlainText('')).toBe(false);

    // Denied clipboard falls back to document.execCommand('copy') and cleans up temp textarea.
    const harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    (globalThis.document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand = () => true;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error('denied');
        },
      },
    });
    expect(await copyPlainText('Fallback text')).toBe(true);
    expect(body.childNodes).toHaveLength(0);

    await harness.teardownScopedDom();
    if (origClipboard) {
      Object.defineProperty(navigator, 'clipboard', origClipboard);
    } else {
      delete (navigator as unknown as Record<string, unknown>).clipboard;
    }
  });

  it('hardens countCodePoints and getContactBriefCharBudget for non-strings, NFD/NFC Vietnamese, lone surrogates, and non-finite bounds (#10778)', () => {
    expect(countCodePoints(null as unknown as string)).toBe(0);
    expect(countCodePoints(undefined as unknown as string)).toBe(0);
    expect(countCodePoints(42 as unknown as string)).toBe(0);

    // Vietnamese NFD and NFC produce identical code point counts.
    const nfdViet = 'Vi\u0065\u0302\u0323t Nam';
    const nfcViet = 'Việt Nam';
    expect(countCodePoints(nfdViet)).toBe(countCodePoints(nfcViet));
    expect(countCodePoints(nfdViet)).toBe(8);

    // Lone UTF-16 surrogates are stripped while valid surrogate pairs (emoji) are kept.
    expect(countCodePoints('ab\uD800cd\uDC00')).toBe(4);
    expect(countCodePoints('Xin chào 👋')).toBe(10);

    // Non-finite maxChars fall back to CONTACT_BRIEF_DRAFT_MAX_CHARS without NaN/Infinity.
    for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const budget = getContactBriefCharBudget(nfdViet, badMax);
      expect(budget).toEqual({
        used: 8,
        max: CONTACT_BRIEF_DRAFT_MAX_CHARS,
        remaining: CONTACT_BRIEF_DRAFT_MAX_CHARS - 8,
        nearLimit: false,
        atLimit: false,
      });
    }

    // Finite <= 0 or fractional bounds clamp cleanly to >= 1.
    expect(getContactBriefCharBudget('', 0)).toEqual({
      used: 0,
      max: 1,
      remaining: 1,
      nearLimit: false,
      atLimit: false,
    });
    expect(getContactBriefCharBudget('a', -5)).toEqual({
      used: 1,
      max: 1,
      remaining: 0,
      nearLimit: true,
      atLimit: true,
    });
    expect(getContactBriefCharBudget('ab', 0.5)).toEqual({
      used: 2,
      max: 1,
      remaining: 0,
      nearLimit: true,
      atLimit: true,
    });
  });

  it('hardens buildContactBriefCopyText against invisible-only drafts, bidi/control spoofing, and NFD text (#10778)', () => {
    const invisibleOnly =
      '\u200B\u200C\u200D\u202E\u00AD\u034F\u115F\u1160\u180B\u180E\u2800\u3164\uFFA0\uFFF9\u0007\uD800 \n\t';
    expect(buildContactBriefCopyText(invisibleOnly, '  Co\u0302ng ty Hoa Mai\u202E  ')).toBe('Công ty Hoa Mai');

    // Multiline draft preserves newlines and tabs while normalizing CRLF, NFC, and stripping controls/bidi/fillers.
    expect(
      buildContactBriefCopyText(
        'Do\u0300ng 1\u200B\r\n\tDo\u0300ng 2\u0000\u202E\u2800\uD800',
        'Fallback brief',
      ),
    ).toBe('Dòng 1\n\tDòng 2');

    // Non-string inputs never throw.
    expect(buildContactBriefCopyText(null as unknown as string, undefined as unknown as string)).toBe('');
    expect(buildContactBriefCopyText(invisibleOnly, invisibleOnly)).toBe('');
  });

  it('hardens filterHrAttachTargets for invisible/bidi/NFD normalization, dedupe, and 24-token cap (#10778)', () => {
    const targets = [
      {
        id: 'c1',
        name: 'Ngu\u200Bye\u0302\u0303n Thi\u0323 Mai',
        label: 'Nguye\u0302\u0303n Thi\u0323 Mai (Ke\u0302\u0301 toa\u0301n tru\u031Bo\u031B\u0309ng)\u202E',
      },
      {
        id: 'c2',
        name: 'Đặng Quốc Bảo',
        label: 'Đặng Quốc Bảo (Kỹ sư phần mềm)',
      },
    ];

    expect(filterHrAttachTargets(targets, 'ngu\u200Byen\u202E \u0007ma\u0300i\uD800').map((t) => t.id)).toEqual(['c1']);
    expect(filterHrAttachTargets(targets, 'ke\u0302\u0301\ttoa\u0301n').map((t) => t.id)).toEqual(['c1']);
    expect(filterHrAttachTargets(targets, 'khong\u200B ton\u202E tai').map((t) => t.id)).toEqual([]);

    // Invisible-only or non-string queries return all targets; non-array targets return [].
    expect(filterHrAttachTargets(targets, '\u200B\u202E\u2800\u3164\u0007')).toHaveLength(2);
    expect(filterHrAttachTargets(targets, null as unknown as string)).toHaveLength(2);
    expect(filterHrAttachTargets(null as unknown as typeof targets, 'mai')).toEqual([]);

    // Repeated tokens are deduplicated before enforcing the 24 distinct token cap.
    expect(filterHrAttachTargets(targets, `${'nguyen '.repeat(40)}mai`).map((t) => t.id)).toEqual(['c1']);

    // Distinct query tokens beyond 24 are capped to keep worst-case filtering bounded.
    const richTarget = {
      id: 'rich',
      name: Array.from({ length: 24 }, (_v, i) => `tok${i}`).join(' '),
      label: 'Rich Target',
    };
    const twentyFiveTokens = `${Array.from({ length: 24 }, (_v, i) => `tok${i}`).join(' ')} zzznomatch`;
    expect(filterHrAttachTargets([richTarget], twentyFiveTokens).map((t) => t.id)).toEqual(['rich']);
  });

  it('hardens summarizeInternalMeetingSigners for mixed-case UUIDs, invisible email spoofing, finite bounds, and resolver parity (#10778)', async () => {
    const hexRecorderLower = '01900000-0000-7000-8000-000000abcdef';
    const hexRecorderUpper = hexRecorderLower.toUpperCase();
    const hexAttendeeLower = '01900000-0000-7000-8000-000000fedcba';
    const hexAttendeeUpper = hexAttendeeLower.toUpperCase();
    const mixedSource = {
      meeting: {
        recorderUserId: `  ${hexRecorderLower}\u200B `,
        readers: [hexRecorderUpper, hexAttendeeUpper, ` ${hexAttendeeLower} `, 'u-dup-bidi', 'u-crlf-email'],
      },
      orgMembers: [
        { userId: hexRecorderUpper, displayName: 'Bảo', email: '  \u200Bbao@example.com\u202E ' },
        { userId: hexAttendeeLower, displayName: 'Ánh', email: 'anh@example.com' },
        { userId: 'U-DUP-BIDI', displayName: 'Ánh dup', email: '\u200B\u202EANH@EXAMPLE.COM\u0007\uD800' },
        { userId: 'u-crlf-email', displayName: 'CRLF', email: 'huy@example.com\r\nbcc:evil@example.com' },
      ],
    };
    const readiness = summarizeInternalMeetingSigners(mixedSource);
    // Recorder + Attendee (deduped across case/spaces/bidi) + u-crlf-email (rejected email -> linkOnly).
    expect(readiness).toEqual({ total: 3, withEmail: 2, linkOnly: 1, capped: false });

    // resolveMeetingMinutesSigners shares the exact same userId/email normalization for 1:1 parity.
    const resolved = await resolveMeetingMinutesSigners(
      {
        meeting: {
          id: MEETING_A,
          title: 'Meeting A',
          startedAt: '2026-12-18T07:00:00.000Z',
          createdAt: '2026-12-18T07:00:00.000Z',
          endedAt: null,
          recorderUserId: mixedSource.meeting.recorderUserId,
          readers: mixedSource.meeting.readers,
          summaryTemplate: 'general',
          minutesTemplate: null,
          isRecorder: false,
        },
        results: sharedResultsFor(MEETING_A),
        companyName: 'Acme Co',
        orgMembers: mixedSource.orgMembers,
      },
      {
        recorderRoleLabel: 'Recorder',
        attendeeRoleLabel: 'Attendee',
        externalRoleLabel: 'External',
        unknownMemberLabel: 'Member',
      },
      null,
    );
    expect(resolved).toHaveLength(readiness.total);
    expect(resolved.filter((s) => s.email !== null)).toHaveLength(readiness.withEmail);
    expect(resolved.filter((s) => s.email === null)).toHaveLength(readiness.linkOnly);
    expect(resolved.map((s) => ({ name: s.name, email: s.email, roleLabel: s.roleLabel }))).toEqual([
      { name: 'Bảo', email: 'bao@example.com', roleLabel: 'Recorder' },
      { name: 'Ánh', email: 'anh@example.com', roleLabel: 'Attendee' },
      { name: 'CRLF', email: null, roleLabel: 'Attendee' },
    ]);

    // Non-finite maxSigners falls back to SIGN_MAX_SIGNERS.
    const manyIds = Array.from({ length: SIGN_MAX_SIGNERS + 2 }, (_v, i) => `u-${i}`);
    const manySource = {
      meeting: { recorderUserId: manyIds[0]!, readers: manyIds.slice(1) },
      orgMembers: manyIds.map((userId, i) => ({ userId, displayName: `User ${i}`, email: `u${i}@example.com` })),
    };
    for (const badLimit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(summarizeInternalMeetingSigners(manySource, badLimit)).toEqual({
        total: SIGN_MAX_SIGNERS,
        withEmail: SIGN_MAX_SIGNERS,
        linkOnly: 0,
        capped: true,
      });
    }

    // Negative / zero maxSigners clamps to 0.
    expect(summarizeInternalMeetingSigners(manySource, -3)).toEqual({
      total: 0,
      withEmail: 0,
      linkOnly: 0,
      capped: true,
    });
    expect(
      summarizeInternalMeetingSigners(
        {
          meeting: { recorderUserId: '', readers: null as unknown as string[] },
          orgMembers: null as unknown as [],
        },
        0,
      ),
    ).toEqual({ total: 0, withEmail: 0, linkOnly: 0, capped: false });
  });

  it('hardens owner deletion visibility counts and emptied-later-page finite guards (#10778)', () => {
    expect(countOwnerDeletionVisibility(null as unknown as [])).toEqual({ all: 0, attendees: 0, org: 0 });
    const sparse = [
      { id: '1', visibility: 'attendees' as const },
      null as unknown as { id: string; visibility: 'attendees' },
      undefined as unknown as { id: string; visibility: 'org' },
      { id: '2', visibility: 'org' as const },
    ];
    expect(countOwnerDeletionVisibility(sparse)).toEqual({ all: 2, attendees: 1, org: 1 });
    expect(filterOwnerDeletionItems(sparse, 'all')).toHaveLength(2);
    expect(filterOwnerDeletionItems(null as unknown as typeof sparse, 'org')).toEqual([]);

    expect(isOwnerDeletionEmptiedLaterPage(['c1'], Number.NaN)).toBe(false);
    expect(isOwnerDeletionEmptiedLaterPage(['c1'], Number.POSITIVE_INFINITY)).toBe(false);
    expect(isOwnerDeletionEmptiedLaterPage(['c1'], Number.NEGATIVE_INFINITY)).toBe(false);
    expect(isOwnerDeletionEmptiedLaterPage(['c1'], -1)).toBe(true);
    expect(isOwnerDeletionEmptiedLaterPage(['c1'], 0)).toBe(true);
    expect(isOwnerDeletionEmptiedLaterPage(null as unknown as [], 0)).toBe(false);
    expect(getOwnerDeletionPageNumber(null as unknown as [])).toBe(1);
    expect(popOwnerDeletionPage(null as unknown as [])).toEqual([]);
  });

  it('hardens copyPlainText and execPlainTextCopyFallback for invisible inputs and keyboard focus restore (#10778)', async () => {
    const copied: string[] = [];
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const harness = createScopedDomHarness();
    let domInstalled = false;
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (txt: string) => {
            copied.push(txt);
          },
        },
      });

      // Rejects non-strings, whitespace-only, and invisible-only inputs cleanly without invoking clipboard.
      expect(await copyPlainText(null as unknown as string)).toBe(false);
      expect(await copyPlainText(undefined as unknown as string)).toBe(false);
      expect(await copyPlainText('   \n\t  ')).toBe(false);
      expect(await copyPlainText('\u200B\u202E\u2800\u3164\u0007\uD800')).toBe(false);
      expect(copied).toEqual([]);

      // Sanitizes bidi/control/lone-surrogate characters and normalizes NFC before writing.
      expect(await copyPlainText('Co\u0302ng ty\u202E\u0007\uD800')).toBe(true);
      expect(copied).toEqual(['Công ty']);

      // Fallback restores focus to triggering Copy button with { preventScroll: true } in finally.
      const body = harness.installScopedDom();
      domInstalled = true;
      const triggerBtn = new FakeDomNode(1, 'button');
      body.appendChild(triggerBtn);
      const focusCalls: unknown[] = [];
      const origFocus = triggerBtn.focus.bind(triggerBtn);
      triggerBtn.focus = ((opts?: { preventScroll?: boolean }) => {
        focusCalls.push(opts);
        origFocus();
      }) as unknown as typeof triggerBtn.focus;
      triggerBtn.focus();
      focusCalls.length = 0;

      expect(globalThis.document.activeElement).toBe(triggerBtn);
      let copiedInTextarea = '';
      (globalThis.document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand = () => {
        const ta = body.querySelector('textarea');
        copiedInTextarea = ta?.value ?? '';
        // During copy, focus moved to the temporary textarea.
        expect(globalThis.document.activeElement).toBe(ta);
        return true;
      };

      expect(execPlainTextCopyFallback('\u200B\u202E\u2800')).toBe(false);
      expect(execPlainTextCopyFallback(null as unknown as string)).toBe(false);
      expect(execPlainTextCopyFallback('Brief\u202E\r\nLine 2')).toBe(true);
      expect(copiedInTextarea).toBe('Brief\nLine 2');
      expect(body.childNodes).toEqual([triggerBtn]);
      expect(globalThis.document.activeElement).toBe(triggerBtn);
      expect(focusCalls).toEqual([{ preventScroll: true }]);

      // Even when execCommand throws, temp textarea is removed and focus is restored.
      focusCalls.length = 0;
      (globalThis.document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand = () => {
        throw new Error('copy blocked');
      };
      expect(execPlainTextCopyFallback('Retry copy')).toBe(false);
      expect(body.childNodes).toEqual([triggerBtn]);
      expect(globalThis.document.activeElement).toBe(triggerBtn);
      expect(focusCalls).toEqual([{ preventScroll: true }]);

      // Detached previousFocus is NOT refocused, and throwing focus() never propagates.
      focusCalls.length = 0;
      (globalThis.document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand = () => {
        body.removeChild(triggerBtn);
        return true;
      };
      expect(execPlainTextCopyFallback('Detached copy')).toBe(true);
      expect(focusCalls).toEqual([]);

      const throwingFocusBtn = new FakeDomNode(1, 'button');
      body.appendChild(throwingFocusBtn);
      (globalThis.document as unknown as { activeElement: unknown }).activeElement = throwingFocusBtn;
      throwingFocusBtn.focus = () => {
        throw new Error('focus denied');
      };
      (globalThis.document as unknown as { execCommand?: (cmd: string) => boolean }).execCommand = () => true;
      expect(execPlainTextCopyFallback('Throw focus copy')).toBe(true);
      expect(body.childNodes).toEqual([throwingFocusBtn]);
    } finally {
      if (domInstalled) await harness.teardownScopedDom();
      if (origClipboard) {
        Object.defineProperty(navigator, 'clipboard', origClipboard);
      } else {
        delete (navigator as unknown as Record<string, unknown>).clipboard;
      }
    }
  });
});

describe('mounted governance & handoffs workbench DOM tests (#9883)', () => {
  const domHarness = createScopedDomHarness();
  let origClipboard: PropertyDescriptor | undefined;
  let clipboardTexts: string[];

  beforeEach(() => {
    state.qc.clear();
    state.modules = ['kernel', 'crm', 'finance', 'meetings', 'hr', 'sign'];
    state.throwOnModules = false;
    state.currentOrg = 'acme';
    state.toasts = [];
    state.rpcCalls = [];
    state.ownerListCalls = 0;
    state.ownerPages = {};
    state.saveDraftCalls = [];
    state.saveDraftError = null;
    state.attachError = null;
    state.detachDeferred = null;
    state.detachCalls = 0;
    state.ownerDeleteError = null;
    state.ownerDeleteCalls = [];
    state.stepUpMounts = 0;
    state.handoffError = null;
    state.downloadDeferred = null;
    state.downloadError = null;
    state.navigated = [];
    setOrgModules(null);
    setActiveLocale('en');

    clipboardTexts = [];
    origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (txt: string) => {
          clipboardTexts.push(txt);
        },
      },
    });
  });

  afterEach(async () => {
    state.throwOnModules = false;
    setOrgModules(null);
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
    if (origClipboard) {
      Object.defineProperty(navigator, 'clipboard', origClipboard);
    } else {
      delete (navigator as unknown as Record<string, unknown>).clipboard;
    }
  });

  function mount(locale: 'en' | 'vi' = 'en') {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const wrap = (child: ReactNode) => (
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          {child}
        </IntlProvider>
      </QueryClientProvider>
    );
    return {
      container,
      render: async (next: ReactNode) => {
        await act(async () => {
          root.render(wrap(next));
        });
      },
    };
  }

  it('ContactMeetingFacts isolates same-contact state across meetings, copies AI-off brief, counts chars, and saves on Ctrl+Enter', async () => {
    const draftA: MeetingBriefDraftListOutput = {
      drafts: [
        {
          id: 'draft-a',
          partyId: PARTY_SHARED,
          targetKind: 'meeting',
          targetId: MEETING_A,
          body: 'Meeting A private draft',
          updatedAt: '2026-12-18T08:00:00.000Z',
        },
      ],
    };
    state.qc.setQueryData(['crm', 'contacts', 'meetingFacts', { targetKind: 'meeting', targetId: MEETING_A }], factsFor(MEETING_A));
    state.qc.setQueryData(['meetings', 'briefDraft', 'list', { targetKind: 'meeting', targetId: MEETING_A }], draftA);
    state.qc.setQueryData(['crm', 'contacts', 'meetingFacts', { targetKind: 'meeting', targetId: MEETING_B }], factsFor(MEETING_B));
    state.qc.setQueryData(['meetings', 'briefDraft', 'list', { targetKind: 'meeting', targetId: MEETING_B }], { drafts: [] });
    state.qc.setQueryData(['ai', 'meter', { module: 'crm' }], { aiOn: false, state: 'none', percent: null, scope: null, resetAt: '2027-01-01T00:00:00.000Z' });

    const mounted = mount();
    await mounted.render(
      <ContactMeetingFacts slug="acme" targetKind="meeting" targetId={MEETING_A} linkedMeetingId={MEETING_A} isRecorder canRead />,
    );

    // Live n / 8000 counter + Ctrl+Enter save on Meeting A.
    const counter = mounted.container.querySelector('[data-testid="contact-facts-char-count"]');
    expect(counter?.textContent).toBe('23 / 8000');

    const textarea = mounted.container.querySelector('[data-testid="contact-facts-draft-input"]');
    expect(textarea).not.toBeNull();
    await act(async () => {
      setInputValue(textarea!, 'Edited draft for Meeting A');
    });
    expect(mounted.container.querySelector('[data-testid="contact-facts-char-count"]')?.textContent).toBe('26 / 8000');

    await act(async () => {
      textarea!.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        bubbles: true,
        cancelable: true,
      });
    });
    await waitUntil(() => state.saveDraftCalls.length === 1, 'Ctrl+Enter saved draft');
    expect(state.saveDraftCalls[0]).toEqual({ targetId: MEETING_A, body: 'Edited draft for Meeting A' });

    // Switch to Meeting B with the SAME contact partyId: draft textarea and status must NOT leak from Meeting A!
    await mounted.render(
      <ContactMeetingFacts slug="acme" targetKind="meeting" targetId={MEETING_B} linkedMeetingId={MEETING_B} isRecorder canRead />,
    );
    expect(mounted.container.querySelector('[data-testid="contact-facts-draft-input"]')).toBeNull();
    expect(mounted.container.querySelector('[data-testid="contact-facts-status"]')).toBeNull();
    expect(mounted.container.querySelector('[data-testid="contact-facts-keep-draft"]')).not.toBeNull();

    // 1-click Copy Brief works with AI off and without saving a draft, announcing polite status.
    const copyBtn = mounted.container.querySelector('[data-testid="contact-facts-copy-brief"]');
    expect(copyBtn).not.toBeNull();
    await act(async () => {
      clickNode(copyBtn!);
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="contact-facts-copy-status"]') !== null, 'copy status shown');
    expect(mounted.container.querySelector('[data-testid="contact-facts-copy-status"]')?.getAttribute('aria-live')).toBe('polite');
    expect(clipboardTexts[0]).toContain('Công ty Hoa Mai');
    expect(clipboardTexts[0]).toContain('Gói tư vấn thuế');

    // Throwing installedModules() never crashes render.
    state.throwOnModules = true;
    await mounted.render(
      <ContactMeetingFacts slug="acme" targetKind="meeting" targetId={MEETING_B} linkedMeetingId={MEETING_B} isRecorder canRead />,
    );
    expect(mounted.container.querySelector('[data-testid="contact-meeting-facts"]')).toBeNull();
  });

  it('ContactMeetingFacts resets collapsible open state on targetId change', async () => {
    state.qc.setQueryData(['crm', 'contacts', 'meetingFacts', { targetKind: 'agenda', targetId: MEETING_A }], factsFor(MEETING_A));
    state.qc.setQueryData(['crm', 'contacts', 'meetingFacts', { targetKind: 'agenda', targetId: MEETING_B }], factsFor(MEETING_B));
    state.qc.setQueryData(['meetings', 'briefDraft', 'list', { targetKind: 'agenda', targetId: MEETING_A }], { drafts: [] });
    state.qc.setQueryData(['meetings', 'briefDraft', 'list', { targetKind: 'agenda', targetId: MEETING_B }], { drafts: [] });

    const mounted = mount();
    await mounted.render(<ContactMeetingFacts slug="acme" targetKind="agenda" targetId={MEETING_A} collapsible canRead />);

    const toggle = mounted.container.querySelector('[data-testid="contact-facts-toggle"]');
    await act(async () => {
      clickNode(toggle!);
    });
    expect(mounted.container.querySelector('[data-testid="contact-meeting-facts"]')).not.toBeNull();

    await mounted.render(<ContactMeetingFacts slug="acme" targetKind="agenda" targetId={MEETING_B} collapsible canRead />);
    expect(mounted.container.querySelector('[data-testid="contact-meeting-facts"]')).toBeNull();
  });

  it('MeetingHrAttachPanel filters diacritic-insensitively, copies PDPL notice, guards detach races, and resets on meetingId change', async () => {
    const linksA: MeetingsHrLinksResult = {
      enabled: true,
      legalSignOffReady: true,
      items: [{ id: 'link-1', copyId: COPY_ID_1, createdAt: '2026-12-18T08:00:00.000Z' }],
    };
    const linksB: MeetingsHrLinksResult = { enabled: true, legalSignOffReady: true, items: [] };
    state.qc.setQueryData(['org', 'get'], { role: 'owner' });
    state.qc.setQueryData(['meetings', 'minutesHr', 'list', { meetingId: MEETING_A }], linksA);
    state.qc.setQueryData(['meetings', 'minutesHr', 'list', { meetingId: MEETING_B }], linksB);
    state.qc.setQueryData(['hr', 'recruiting', 'candidates', 'list', {}], [
      { id: 'cand-1', displayName: 'Nguyễn Thị Mai', openingTitle: 'Kế toán trưởng', erasedAt: null },
      { id: 'cand-2', displayName: 'Đặng Quốc Bảo', openingTitle: 'Kỹ sư', erasedAt: null },
    ]);

    const mounted = mount();
    await mounted.render(
      <MeetingHrAttachPanel meetingId={MEETING_A} visibility="attendees" language="vi" isRecorder hasPublished />,
    );

    const openBtn = mounted.container.querySelector('[data-testid="meeting-hr-attach-open"]');
    expect(openBtn).not.toBeNull();
    expect(openBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(openBtn?.getAttribute('aria-controls')).toBeTruthy();
    expect(openBtn?.className).toContain('max-md:min-h-11');
    expect(openBtn?.className).not.toContain('sm:min-h-0');

    await act(async () => {
      clickNode(openBtn!);
    });
    expect(openBtn?.getAttribute('aria-expanded')).toBe('true');

    // Diacritic-insensitive search filter + max-md:min-h-11 on controls.
    const searchInput = mounted.container.querySelector('[data-testid="meeting-hr-attach-target-search"]');
    expect(searchInput?.className).toContain('max-md:min-h-11');
    await act(async () => {
      setInputValue(searchInput!, 'nguyen mai');
    });
    const targetSelect = mounted.container.querySelector('[data-testid="meeting-hr-attach-target"]');
    expect(targetSelect?.className).toContain('max-md:min-h-11');
    expect(targetSelect?.querySelectorAll('option')).toHaveLength(2); // placeholder + Nguyễn Thị Mai
    expect(mounted.container.querySelector('[data-testid="meeting-hr-attach-match-count"]')).not.toBeNull();

    // Select candidate and check PDPL checkbox.
    await act(async () => {
      setSelectValue(targetSelect!, 'cand-1');
    });
    const checkbox = mounted.container.querySelector('[data-testid="meeting-hr-attach-confirm-checkbox"]');
    await act(async () => {
      checkbox!.checked = true;
      checkbox!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    // Copy PDPL notice button copies the active notice text.
    const copyNoticeBtn = mounted.container.querySelector('[data-testid="meeting-hr-attach-copy-notice"]');
    await act(async () => {
      clickNode(copyNoticeBtn!);
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="meeting-hr-attach-copy-status"]') !== null, 'PDPL notice copied');
    expect(clipboardTexts[0]).toBe(HR_MINUTES_COPY_NOTICE.text.vi);

    // Detach double-click race guard: pending detach disables trigger.
    state.detachDeferred = { resolve: () => undefined, reject: () => undefined };
    const detachBtn = mounted.container.querySelector('[data-testid="meeting-hr-attach-detach"]');
    await act(async () => {
      clickNode(detachBtn!);
    });
    const confirmAccept = mounted.container.querySelector('[data-testid="mock-confirm-accept"]');
    await act(async () => {
      clickNode(confirmAccept!);
    });
    expect(state.detachCalls).toBe(1);
    expect(mounted.container.querySelector('[data-testid="meeting-hr-attach-detach"]')?.disabled).toBe(true);

    // Switching meetingId/language resets formOpen, targetSearch, targetId, confirmed checkbox, and noticeLang cleanly.
    await mounted.render(
      <MeetingHrAttachPanel meetingId={MEETING_B} visibility="attendees" language="en" isRecorder hasPublished />,
    );
    expect(mounted.container.querySelector('[data-testid="meeting-hr-attach-form"]')).toBeNull();
    const reopenedToggle = mounted.container.querySelector('[data-testid="meeting-hr-attach-open"]');
    expect(reopenedToggle?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      clickNode(reopenedToggle!);
    });
    expect(mounted.container.querySelector('[data-testid="meeting-hr-attach-target-search"]')?.value).toBe('');
    expect(mounted.container.querySelector('[data-testid="meeting-hr-attach-target"]')?.value).toBe('');
    expect(mounted.container.querySelector('[data-testid="meeting-hr-attach-confirm-checkbox"]')?.checked).toBe(false);
    expect(mounted.container.querySelector('[data-testid="meeting-hr-attach-notice-text"]')?.textContent).toBe(
      HR_MINUTES_COPY_NOTICE.text.en,
    );
  });

  it('MeetingMinutesSignHandoff renders stale status, signer readiness, mobile targets, and isolates errors on meeting change', async () => {
    const sourceA = {
      meeting: {
        id: MEETING_A,
        title: 'Meeting A',
        startedAt: '2026-12-18T07:00:00.000Z',
        createdAt: '2026-12-18T07:00:00.000Z',
        endedAt: null,
        recorderUserId: USER_RECORDER,
        readers: [USER_RECORDER, USER_ATTENDEE, USER_NOMAIL],
        summaryTemplate: 'general' as const,
        minutesTemplate: null,
        isRecorder: true,
      },
      results: sharedResultsFor(MEETING_A),
      companyName: 'Acme Co',
      orgMembers: [
        { userId: USER_RECORDER, displayName: 'Bảo', email: 'bao@example.com' },
        { userId: USER_ATTENDEE, displayName: 'Ánh', email: 'anh@example.com' },
        { userId: USER_NOMAIL, displayName: 'Huy', email: '' },
      ],
    };
    const sourceB = {
      ...sourceA,
      meeting: { ...sourceA.meeting, id: MEETING_B, title: 'Meeting B' },
      results: sharedResultsFor(MEETING_B, 'Updated meeting B summary.'),
    };
    const staleEnvelope: SignEnvelopeBySourceItem = {
      sourceId: MEETING_A,
      envelopeId: ENVELOPE_ID,
      title: 'Meeting minutes - Meeting A',
      status: 'completed',
      sealStatus: 'sealed',
      sealedFileId: SEALED_FILE_ID,
      certificateCode: 'CS-1',
      completedAt: '2026-12-18T08:00:00.000Z',
      signerCount: 3,
      signedCount: 3,
      stale: true,
      createdAt: '2026-12-18T07:30:00.000Z',
      updatedAt: '2026-12-18T08:00:00.000Z',
    };

    const mounted = mount();
    await mounted.render(<MeetingMinutesSignHandoff source={sourceA} envelope={staleEnvelope} signEnabled />);

    // Stale role="status" notice + deterministic signer readiness + max-md:min-h-11.
    const staleNotice = mounted.container.querySelector('[data-testid="meeting-minutes-sign-stale-notice"]');
    expect(staleNotice?.getAttribute('role')).toBe('status');
    expect(mounted.container.querySelector('[data-testid="meeting-minutes-sign-readiness"]')?.textContent).toContain('3 internal signers ready');
    expect(mounted.container.querySelector('[data-testid="meeting-minutes-sign-readiness"]')?.textContent).toContain('2 by email, 1 by signing link');
    const sendBtn = mounted.container.querySelector('[data-testid="meeting-minutes-send-esign"]');
    expect(sendBtn?.className).toContain('max-md:min-h-11');

    // Trigger handoff error on Meeting A, then switch to Meeting B: error resets cleanly.
    state.handoffError = new Error('upload failed');
    await act(async () => {
      clickNode(sendBtn!);
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="meeting-minutes-sign-error"]') !== null, 'handoff error shown');

    await mounted.render(<MeetingMinutesSignHandoff source={sourceB} envelope={{ ...staleEnvelope, sourceId: MEETING_B, stale: false }} signEnabled />);
    expect(mounted.container.querySelector('[data-testid="meeting-minutes-sign-error"]')).toBeNull();
    expect(mounted.container.querySelector('[data-testid="meeting-minutes-sign-stale-notice"]')).toBeNull();
    const downloadBtn = mounted.container.querySelector('[data-testid="meeting-minutes-download-sealed"]');
    expect(downloadBtn?.className).toContain('max-md:min-h-11');

    // Trigger sealed-PDF download error on Meeting B, then switch back to Meeting A: downloadSealed error resets too.
    state.downloadError = new Error('download failed');
    await act(async () => {
      clickNode(downloadBtn!);
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="meeting-minutes-sign-error"]') !== null, 'download error shown');
    await mounted.render(<MeetingMinutesSignHandoff source={sourceA} envelope={staleEnvelope} signEnabled />);
    expect(mounted.container.querySelector('[data-testid="meeting-minutes-sign-error"]')).toBeNull();
  });

  it('MeetingOwnerDeletion clears deleting on errors, resets StepUpPrompt on row switch, filters metadata-only without extra RPCs, and handles Previous/emptied page', async () => {
    const page1: MeetingOwnerList = {
      items: [
        {
          id: MEETING_A,
          recorderUserId: USER_RECORDER,
          startedAt: '2026-12-18T02:00:00.000Z',
          visibility: 'attendees',
          status: 'completed',
          audioRetentionDate: '2027-02-01',
          videoRetentionDate: null,
          textRetentionDate: null,
        },
        {
          id: MEETING_B,
          recorderUserId: USER_ATTENDEE,
          startedAt: '2026-12-17T02:00:00.000Z',
          visibility: 'org',
          status: 'completed',
          audioRetentionDate: '2027-02-01',
          videoRetentionDate: null,
          textRetentionDate: null,
        },
      ],
      next: { afterStartedAt: '2026-12-17T02:00:00.000Z', afterId: MEETING_B },
    };
    state.ownerPages.first = page1;
    state.ownerPages[MEETING_B] = { items: [], next: null };

    const mounted = mount();
    await mounted.render(<MeetingOwnerDeletion nameOf={(id) => (id === USER_RECORDER ? 'Lan' : 'Minh')} />);
    await waitUntil(() => mounted.container.querySelectorAll('[data-testid="meeting-owner-row"]').length === 2, 'page 1 loaded');

    const callsAfterLoad = state.ownerListCalls;
    expect(mounted.container.querySelector('[data-testid="meeting-owner-page-indicator"]')?.textContent).toBe('Page 1');

    // Metadata-only visibility filter pills: ZERO extra ownerList calls!
    const attendeesPill = mounted.container.querySelector('[data-testid="meeting-owner-filter-attendees"]');
    expect(attendeesPill?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(attendeesPill!);
    });
    expect(mounted.container.querySelectorAll('[data-testid="meeting-owner-row"]')).toHaveLength(1);
    expect(state.ownerListCalls).toBe(callsAfterLoad);

    const allPill = mounted.container.querySelector('[data-testid="meeting-owner-filter-all"]');
    await act(async () => {
      clickNode(allPill!);
    });
    expect(mounted.container.querySelectorAll('[data-testid="meeting-owner-row"]')).toHaveLength(2);

    // Non-step-up error clears deleting cleanly (no stuck state).
    state.ownerDeleteError = new Error('network error');
    const deleteBtns = mounted.container.querySelectorAll('button').filter((b) => b.textContent === 'Delete');
    expect(deleteBtns[0]?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(deleteBtns[0]!);
    });
    await act(async () => {
      clickNode(mounted.container.querySelector('[data-testid="mock-confirm-accept"]')!);
    });
    await waitUntil(() => state.toasts.some((item) => item.tone === 'error'), 'error toast shown');
    expect(mounted.container.querySelector('[data-testid="meeting-owner-step-up"]')).toBeNull();

    // Step-up prompt on row 1 resets cleanly when switching to row 2.
    state.ownerDeleteError = Object.assign(new Error('step up'), { code: 'STEP_UP_REQUIRED' });
    await act(async () => {
      clickNode(deleteBtns[0]!);
    });
    await act(async () => {
      clickNode(mounted.container.querySelector('[data-testid="mock-confirm-accept"]')!);
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="meeting-owner-step-up"]') !== null, 'step up shown for row 1');
    expect(state.stepUpMounts).toBe(1);

    // Clicking Delete on row 2 clears stale StepUpPrompt immediately and mounts fresh prompt if row 2 also requires step-up.
    await act(async () => {
      clickNode(deleteBtns[1]!);
    });
    expect(mounted.container.querySelector('[data-testid="meeting-owner-step-up"]')).toBeNull();
    await act(async () => {
      clickNode(mounted.container.querySelector('[data-testid="mock-confirm-accept"]')!);
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="meeting-owner-step-up"]') !== null, 'step up shown for row 2');
    expect(state.stepUpMounts).toBe(2);

    // Next page -> emptied Page 2 shows polite role="status" message + Previous/First buttons with max-md:min-h-11.
    const nextBtn = mounted.container.querySelector('[data-testid="meeting-owner-next"]');
    expect(nextBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(nextBtn!);
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="meeting-owner-emptied-page"]') !== null, 'emptied page notice');
    expect(mounted.container.querySelector('[data-testid="meeting-owner-emptied-page"]')?.getAttribute('role')).toBe('status');
    expect(mounted.container.querySelector('[data-testid="meeting-owner-page-indicator"]')?.textContent).toBe('Page 2');
    const prevBtn = mounted.container.querySelector('[data-testid="meeting-owner-prev"]');
    expect(prevBtn?.className).toContain('max-md:min-h-11');
    const firstBtn = mounted.container.querySelector('[data-testid="meeting-owner-first"]');
    expect(firstBtn?.className).toContain('max-md:min-h-11');

    // Clicking Previous returns to Page 1.
    await act(async () => {
      clickNode(prevBtn!);
    });
    await waitUntil(() => mounted.container.querySelector('[data-testid="meeting-owner-page-indicator"]')?.textContent === 'Page 1', 'returned to Page 1');
  });
});
