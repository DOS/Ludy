// SPDX-License-Identifier: AGPL-3.0-only
// Unit, StrictMode mounted DOM, cross-meeting state-isolation, deal deduplication, clipboard fallback,
// accessibility (>= 44px touch targets, focus return, IME Escape guard), and VI/EN parity tests for the
// Meeting Organization, Labels, Context Links & Template/Title Suggestions Workbench (#9874).
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MEETING_LABELS_MAX,
  labelProblem,
  type LabelSuggestAnswer,
  type MeetingLabels as MeetingLabelsData,
  type MeetingLink,
  type MeetingLinkSuggested,
  type TemplateSuggestion,
  type TemplateVyAnswer,
  type TitleAnswer,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  VN_SME_QUICK_LABEL_PRESETS,
  availableQuickLabelPresets,
  copyOrganizationText,
  dedupeDealsById,
  filterUnlinkedDeals,
  filterUnlinkedSuggestions,
  formatLinkedContextSummary,
  formatTitleCandidateForCopy,
  hasDuplicateMeetingLabel,
  markLinkedParties,
  planBulkLabelAccept,
  quickLabelPresetsForLocale,
  remainingMeetingLabelSlots,
  sanitizeOrganizationInline,
} from '../src/lib/meeting-organization-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const M1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01';
const M2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a02';
const PARTY_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a11';
const PARTY_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a12';
const PARTY_3 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a13';
const DEAL_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a21';
const DEAL_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a22';
const PROJECT_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a31';
const LINK_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a41';
const LINK_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a42';
const LINK_3 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a43';
const LABEL_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a51';
const LABEL_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a52';
const LABEL_3 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a53';

const rpcState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'meetings', 'crm', 'projects'] as string[],
  labelAdd: vi.fn<(input: { meetingId: string; label: string }) => Promise<{ meetingId: string; labelId: string; label: string; created: boolean }>>(),
  labelRemove: vi.fn<(input: { meetingId: string; labelId: string }) => Promise<{ meetingId: string; labelId: string }>>(),
  labelSuggest: vi.fn<(input: { meetingId: string }) => Promise<LabelSuggestAnswer>>(),
  linkAdd: vi.fn<(input: { meetingId: string; kind: string; targetId: string }) => Promise<MeetingLink>>(),
  linkRemove: vi.fn<(input: { meetingId: string; linkId: string }) => Promise<{ meetingId: string; linkId: string; removed: boolean }>>(),
  partySearch: vi.fn<(input: { q: string; limit: number }) => Promise<Array<{ id: string; name: string }>>>(),
  templateVy: vi.fn<(input: { meetingId: string }) => Promise<TemplateVyAnswer>>(),
  setTemplate: vi.fn<(input: { meetingId: string; summaryTemplate: string }) => Promise<unknown>>(),
  titleSuggest: vi.fn<(input: { meetingId: string }) => Promise<TitleAnswer>>(),
  rename: vi.fn<(input: { meetingId: string; title: string }) => Promise<unknown>>(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: rpcState.modules }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            const route = path.join('.');
            return {
              queryKey: key,
              queryFn: () => {
                if (route === 'crm.parties.search') {
                  return rpcState.partySearch(opts?.input as { q: string; limit: number });
                }
                const cached = rpcState.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'key' || prop === 'queryKey') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.label.add') return rpcState.labelAdd;
          if (route === 'meetings.label.remove') return rpcState.labelRemove;
          if (route === 'meetings.label.suggest') return rpcState.labelSuggest;
          if (route === 'meetings.links.add') return rpcState.linkAdd;
          if (route === 'meetings.links.remove') return rpcState.linkRemove;
          if (route === 'meetings.templateSuggest.vy') return rpcState.templateVy;
          if (route === 'meetings.setTemplate') return rpcState.setTemplate;
          if (route === 'meetings.title.suggest') return rpcState.titleSuggest;
          if (route === 'meetings.rename') return rpcState.rename;
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: rpcState.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingLabels } = await import('../src/components/meeting-labels.tsx');
const { MeetingLabelSuggest } = await import('../src/components/meeting-label-suggest.tsx');
const { MeetingLinks } = await import('../src/components/meeting-links.tsx');
const { MeetingTemplateSuggest } = await import('../src/components/meeting-template-suggest.tsx');
const { MeetingTitleSuggest } = await import('../src/components/meeting-title.tsx');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected input node');
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected select node');
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function keyDownNode(
  node: FakeDomNode | null | undefined,
  key: string,
  extra: { isComposing?: boolean; keyCode?: number } = {},
): void {
  if (!node) throw new Error('Expected node for keydown');
  node.dispatchEvent({
    type: 'keydown',
    key,
    isComposing: extra.isComposing ?? false,
    keyCode: extra.keyCode ?? (key === 'Escape' ? 27 : 0),
    bubbles: true,
    cancelable: true,
  });
}

function submitForm(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected form node');
  node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

async function flushRaf(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flattenKeys(node: unknown, prefix = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[prefix, node]];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
    flattenKeys(v, prefix ? `${prefix}.${k}` : k),
  );
}

describe('meeting-organization-workbench pure helpers (#9874)', () => {
  it('provides valid deterministic VN SME quick-label presets for both vi and en locales', () => {
    expect(quickLabelPresetsForLocale('vi')).toEqual(VN_SME_QUICK_LABEL_PRESETS.vi);
    expect(quickLabelPresetsForLocale('vi-VN')).toEqual(VN_SME_QUICK_LABEL_PRESETS.vi);
    expect(quickLabelPresetsForLocale('en')).toEqual(VN_SME_QUICK_LABEL_PRESETS.en);
    for (const preset of [...VN_SME_QUICK_LABEL_PRESETS.vi, ...VN_SME_QUICK_LABEL_PRESETS.en]) {
      expect(labelProblem(preset), preset).toBeNull();
    }
  });

  it('detects normalized duplicate labels and filters presets by remaining capacity', () => {
    expect(remainingMeetingLabelSlots(2)).toBe(3);
    expect(remainingMeetingLabelSlots(MEETING_LABELS_MAX + 2)).toBe(0);
    expect(hasDuplicateMeetingLabel(['Họp tuần', 'Khách Hoa Sen'], '  họp   TUẦN ')).toBe(true);
    expect(hasDuplicateMeetingLabel(['Họp tuần'], 'Báo giá')).toBe(false);
    expect(hasDuplicateMeetingLabel(['Họp tuần'], '   ')).toBe(false);

    const presets = availableQuickLabelPresets(['họp tuần', 'Báo giá'], VN_SME_QUICK_LABEL_PRESETS.vi);
    expect(presets).not.toContain('Họp tuần');
    expect(presets).not.toContain('Báo giá');
    expect(presets).toContain('Khách hàng');

    expect(availableQuickLabelPresets(['A', 'B', 'C', 'D', 'E'], VN_SME_QUICK_LABEL_PRESETS.vi)).toEqual([]);
  });

  it('plans capped bulk label accept while deduplicating existing and repeated suggestions', () => {
    const plan = planBulkLabelAccept(
      ['Họp tuần', 'Khách hàng', 'Báo giá'],
      ['họp   tuần', 'Dự án', 'dự án', 'Nội bộ', 'Nhà cung cấp'],
      MEETING_LABELS_MAX,
    );
    expect(plan).toEqual({
      toAdd: ['Dự án', 'Nội bộ'],
      skippedDuplicate: 2,
      skippedCapacity: 1,
      remaining: 2,
    });
  });

  it('deduplicates deals across linked parties and filters already-linked contacts, deals, and suggestions', () => {
    const deals = [
      { id: DEAL_1, title: 'Gói kế toán', partyName: 'Công ty A' },
      { id: DEAL_1, title: 'Gói kế toán', partyName: 'Công ty B' },
      { id: DEAL_2, title: 'Gói ERP', partyName: 'Công ty B' },
    ];
    expect(dedupeDealsById(deals)).toHaveLength(2);
    expect(filterUnlinkedDeals(deals, new Set([DEAL_1])).map((d) => d.id)).toEqual([DEAL_2]);

    const marked = markLinkedParties(
      [
        { id: PARTY_1, name: 'Acme' },
        { id: PARTY_1, name: 'Acme' },
        { id: PARTY_2, name: 'Hoa Sen' },
      ],
      new Set([PARTY_1]),
    );
    expect(marked).toEqual([
      { party: { id: PARTY_1, name: 'Acme' }, alreadyLinked: true },
      { party: { id: PARTY_2, name: 'Hoa Sen' }, alreadyLinked: false },
    ]);

    const suggested: MeetingLinkSuggested = {
      tainted: true,
      ai: 'off',
      parties: [
        { partyId: PARTY_1, name: 'Acme', mentions: 2, invited: true },
        { partyId: PARTY_2, name: 'Hoa Sen', mentions: 1, invited: false },
      ],
      deals: [
        { dealId: DEAL_1, title: 'Gói A', partyId: PARTY_1, partyName: 'Acme', invited: true },
        { dealId: DEAL_2, title: 'Gói B', partyId: PARTY_2, partyName: 'Hoa Sen', invited: false },
      ],
    };
    const afterPartyLink = filterUnlinkedSuggestions(suggested, [{ kind: 'party', targetId: PARTY_1 }]);
    expect(afterPartyLink.parties.map((p) => p.partyId)).toEqual([PARTY_2]);
    expect(afterPartyLink.deals.map((d) => d.dealId)).toEqual([DEAL_1, DEAL_2]);

    const afterDealLink = filterUnlinkedSuggestions(suggested, [{ kind: 'deal', targetId: DEAL_1 }]);
    expect(afterDealLink.deals).toEqual([]);
  });

  it('formats UUID-scrubbed, bidi/control-safe linked context and title plain text', () => {
    expect(sanitizeOrganizationInline(`Chốt\u202E hợp đồng ${DEAL_1}\nQ4`)).toBe('Chốt hợp đồng Q4');
    expect(formatTitleCandidateForCopy(`Họp chốt giá (${M1})\t\u2066`)).toBe('Họp chốt giá');

    const summary = formatLinkedContextSummary('Liên kết với', [
      { kindLabel: 'Liên hệ', displayName: `Công ty Acme (${PARTY_1})` },
      { kindLabel: 'Cơ hội', displayName: 'Gói kế toán (Công ty Acme)' },
      { kindLabel: 'Dự án', displayName: `   ${PROJECT_1}   ` },
    ]);
    expect(summary).toBe('Liên kết với\n- Liên hệ: Công ty Acme\n- Cơ hội: Gói kế toán (Công ty Acme)');
    expect(summary).not.toContain(PARTY_1);
    expect(summary).not.toContain(PROJECT_1);
    expect(formatLinkedContextSummary('Liên kết với', [{ kindLabel: 'Dự án', displayName: PROJECT_1 }])).toBe('');
  });

  it('copies text with Clipboard API first and falls back cleanly to execCommand("copy")', async () => {
    expect(await copyOrganizationText('   ')).toBe(false);

    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    expect(await copyOrganizationText('Chốt giá Q4', { clipboard: { writeText } })).toBe(true);
    expect(writeText).toHaveBeenCalledWith('Chốt giá Q4');

    const failingWrite = vi.fn<(text: string) => Promise<void>>().mockRejectedValue(new Error('denied'));
    const execCopy = vi.fn<() => boolean>().mockReturnValue(true);
    expect(await copyOrganizationText('Chốt giá Q4', { clipboard: { writeText: failingWrite }, execCopy })).toBe(true);
    expect(execCopy).toHaveBeenCalledTimes(1);

    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const originalNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('blocked')) } },
      });
      const execCommand = vi.fn<(cmd: string) => boolean>().mockReturnValue(true);
      (globalThis.document as unknown as Record<string, unknown>).execCommand = execCommand;
      expect(await copyOrganizationText('Fallback copy')).toBe(true);
      expect(execCommand).toHaveBeenCalledWith('copy');
    } finally {
      if (originalNav) Object.defineProperty(globalThis, 'navigator', originalNav);
      else Reflect.deleteProperty(globalThis, 'navigator');
      await harness.teardownScopedDom();
    }
  });
});

describe('meeting-organization-workbench hardening regressions (#10744)', () => {
  it('guards remainingMeetingLabelSlots against non-finite, negative, and fractional bounds', () => {
    expect(remainingMeetingLabelSlots(Number.NaN)).toBe(MEETING_LABELS_MAX);
    expect(remainingMeetingLabelSlots(Number.POSITIVE_INFINITY)).toBe(MEETING_LABELS_MAX);
    expect(remainingMeetingLabelSlots(Number.NEGATIVE_INFINITY)).toBe(MEETING_LABELS_MAX);
    expect(remainingMeetingLabelSlots(2, Number.NaN)).toBe(MEETING_LABELS_MAX - 2);
    expect(remainingMeetingLabelSlots(2, Number.POSITIVE_INFINITY)).toBe(MEETING_LABELS_MAX - 2);
    expect(remainingMeetingLabelSlots(2, Number.NEGATIVE_INFINITY)).toBe(MEETING_LABELS_MAX - 2);
    expect(remainingMeetingLabelSlots(Number.NaN, Number.POSITIVE_INFINITY)).toBe(MEETING_LABELS_MAX);
    expect(remainingMeetingLabelSlots(undefined as unknown as number, undefined as unknown as number)).toBe(
      MEETING_LABELS_MAX,
    );

    expect(remainingMeetingLabelSlots(-3, 5)).toBe(5);
    expect(remainingMeetingLabelSlots(-0.5, 5)).toBe(5);
    expect(remainingMeetingLabelSlots(2, -1)).toBe(0);
    expect(remainingMeetingLabelSlots(0, -0.2)).toBe(0);
    expect(Object.is(remainingMeetingLabelSlots(-0, 0), 0)).toBe(true);

    expect(remainingMeetingLabelSlots(2.9, 5)).toBe(3);
    expect(remainingMeetingLabelSlots(1.9, 4.8)).toBe(3);
    expect(remainingMeetingLabelSlots(4.9, 4.1)).toBe(0);

    expect(availableQuickLabelPresets(['A', 'B'], VN_SME_QUICK_LABEL_PRESETS.vi, -1)).toEqual([]);
    expect(availableQuickLabelPresets(['A', 'B'], VN_SME_QUICK_LABEL_PRESETS.vi, Number.NaN)).toEqual([
      ...VN_SME_QUICK_LABEL_PRESETS.vi,
    ]);
    const plan = planBulkLabelAccept(['Họp tuần'], ['Khách hàng', 'Báo giá', 'Dự án'], 2.9);
    expect(plan).toEqual({
      toAdd: ['Khách hàng'],
      skippedDuplicate: 0,
      skippedCapacity: 2,
      remaining: 1,
    });
  });

  it('deduplicates and filters case-variant and whitespace-padded UUIDs while skipping blank IDs', () => {
    const dealUpper = DEAL_1.toUpperCase();
    const dealPadded = `  ${DEAL_1.toUpperCase()}  `;
    const partyUpper = PARTY_1.toUpperCase();
    const partyPadded = `  ${PARTY_1}  `;

    const deals = [
      { id: '', title: 'Blank' },
      { id: '   ', title: 'Whitespace' },
      { id: dealUpper, title: 'Gói kế toán (upper)' },
      { id: DEAL_1, title: 'Gói kế toán (lower)' },
      { id: dealPadded, title: 'Gói kế toán (padded)' },
      { id: ` ${DEAL_2} `, title: 'Gói ERP' },
    ];
    expect(dedupeDealsById(deals)).toEqual([
      { id: dealUpper, title: 'Gói kế toán (upper)' },
      { id: ` ${DEAL_2} `, title: 'Gói ERP' },
    ]);
    expect(filterUnlinkedDeals(deals, new Set(['', '  ', DEAL_1])).map((d) => d.title)).toEqual(['Gói ERP']);
    expect(filterUnlinkedDeals(deals, new Set([DEAL_2.toUpperCase()])).map((d) => d.title)).toEqual([
      'Gói kế toán (upper)',
    ]);

    const marked = markLinkedParties(
      [
        { id: '', name: 'Blank' },
        { id: ' \t ', name: 'Whitespace' },
        { id: partyUpper, name: 'Acme upper' },
        { id: partyPadded, name: 'Acme padded' },
        { id: PARTY_2, name: 'Hoa Sen' },
      ],
      new Set(['   ', ` ${PARTY_1} `]),
    );
    expect(marked).toEqual([
      { party: { id: partyUpper, name: 'Acme upper' }, alreadyLinked: true },
      { party: { id: PARTY_2, name: 'Hoa Sen' }, alreadyLinked: false },
    ]);

    const suggested: MeetingLinkSuggested = {
      tainted: true,
      ai: 'off',
      parties: [
        { partyId: '   ', name: 'Blank party', mentions: 1, invited: false },
        { partyId: partyUpper, name: 'Acme upper', mentions: 2, invited: true },
        { partyId: PARTY_2.toUpperCase(), name: 'Hoa Sen upper', mentions: 1, invited: false },
        { partyId: ` ${PARTY_2} `, name: 'Hoa Sen dup', mentions: 1, invited: false },
      ],
      deals: [
        { dealId: '', title: 'Blank deal', partyId: PARTY_2, partyName: 'Hoa Sen', invited: false },
        { dealId: dealUpper, title: 'Gói A upper', partyId: PARTY_1, partyName: 'Acme', invited: true },
        { dealId: ` ${DEAL_1} `, title: 'Gói A dup', partyId: PARTY_1, partyName: 'Acme', invited: true },
        { dealId: DEAL_2, title: 'Gói B', partyId: PARTY_2, partyName: 'Hoa Sen', invited: false },
      ],
    };

    // Blank deal link must not suppress valid suggested deals; case-variant party link filters suggested party.
    const withBlankDealLink = filterUnlinkedSuggestions(suggested, [
      { kind: 'party', targetId: ` ${PARTY_1} ` },
      { kind: 'deal', targetId: '   ' },
    ]);
    expect(withBlankDealLink.parties.map((p) => p.name)).toEqual(['Hoa Sen upper']);
    expect(withBlankDealLink.deals.map((d) => d.title)).toEqual(['Gói A upper', 'Gói B']);

    // Valid uppercase/padded deal link suppresses all suggested deals.
    const withDealLink = filterUnlinkedSuggestions(suggested, [{ kind: 'deal', targetId: dealPadded }]);
    expect(withDealLink.deals).toEqual([]);
  });

  it('normalizes NFC, strips unsafe Unicode/surrogates/tags, converts line separators to spaces, and deduplicates context in O(N)', () => {
    const nfd = 'Ho\u0323p tua\u0302\u0300n';
    const nfc = 'Họp tuần';
    expect(sanitizeOrganizationInline(nfd)).toBe(nfc);

    const unicodeTag = String.fromCodePoint(0xe0000, 0xe0041, 0xe007f);
    const dirty = `A\u0000\u0007\u001F\u007F\u009FB\u00AD\u034F\u180B\u180C\u180D\u180E\u200B\u200C\u200D\u2060\uFEFF${unicodeTag}\u061C\u200E\u200F\u202A\u202E\u2066\u2069\uDC00\uD800C\u0085D\u2028E\u2029F \u{1F4C5}`;
    expect(sanitizeOrganizationInline(dirty)).toBe('ABC D E F 📅');

    // Zero-width obfuscation inside a UUID is stripped before UUID scrubbing.
    const obfuscatedId = `${DEAL_1.slice(0, 8)}\u200B${DEAL_1.slice(8)}`;
    expect(formatTitleCandidateForCopy(`Chốt hợp đồng (${obfuscatedId})`)).toBe('Chốt hợp đồng');
    expect(sanitizeOrganizationInline(123 as unknown as string)).toBe('');

    // NFD and NFC Vietnamese items deduplicate cleanly into a single NFC line.
    const headingNfd = 'Liên kết'.normalize('NFD');
    const kindNfd = 'Liên hệ'.normalize('NFD');
    const nameNfd = 'Công ty Hoàng Hà'.normalize('NFD');
    expect(kindNfd).not.toBe('Liên hệ');
    expect(nameNfd).not.toBe('Công ty Hoàng Hà');
    const summary = formatLinkedContextSummary(headingNfd, [
      { kindLabel: kindNfd, displayName: nameNfd },
      { kindLabel: 'Liên hệ', displayName: 'Công ty Hoàng Hà' },
      { kindLabel: 'Dự án', displayName: '\u200B\uFEFF\u202E\uD800' },
      { kindLabel: 'Cơ hội', displayName: `Gói A\u2028Q4\u0085${DEAL_1}` },
    ]);
    expect(summary).toBe('Liên kết\n- Liên hệ: Công ty Hoàng Hà\n- Cơ hội: Gói A Q4');
  });

  it('enforces strict BCP-47 Vietnamese locale tags in quickLabelPresetsForLocale', () => {
    for (const tag of ['vi', 'VI', ' vi-VN ', 'vi_VN', 'vi-Latn-VN', 'vi-u-ca-gregory']) {
      expect(quickLabelPresetsForLocale(tag), tag).toEqual(VN_SME_QUICK_LABEL_PRESETS.vi);
    }
    for (const bad of [
      'vie',
      'viola',
      'vietnamese',
      'vi-',
      'vi_',
      'vi--VN',
      'vi-VN!',
      'vi-toolongsubtag',
      'en',
      'en-US',
      '',
      '   ',
      null,
      undefined,
      123 as unknown as string,
      {} as unknown as string,
    ]) {
      expect(quickLabelPresetsForLocale(bad), String(bad)).toEqual(VN_SME_QUICK_LABEL_PRESETS.en);
    }
  });

  it('hardens copyOrganizationText against invisible input, sets ARIA/tabIndex, restores focus, and removes textarea safely', async () => {
    const spyWrite = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    expect(await copyOrganizationText(null as unknown as string, { clipboard: { writeText: spyWrite } })).toBe(false);
    expect(await copyOrganizationText(undefined as unknown as string, { clipboard: { writeText: spyWrite } })).toBe(
      false,
    );
    expect(await copyOrganizationText(42 as unknown as string, { clipboard: { writeText: spyWrite } })).toBe(false);
    expect(
      await copyOrganizationText('\u200B\uFEFF\u202E\u00AD\u034F\u180E\u2060\uD800\u0007\u2028\u2029', {
        clipboard: { writeText: spyWrite },
      }),
    ).toBe(false);
    expect(spyWrite).not.toHaveBeenCalled();

    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const originalNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    try {
      // Throwing navigator.clipboard getter still falls back cleanly to execCommand.
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        get() {
          return {
            get clipboard() {
              throw new Error('blocked clipboard getter');
            },
          };
        },
      });

      const body = document.body as unknown as FakeDomNode;
      const triggerBtn = document.createElement('button') as unknown as FakeDomNode;
      body.appendChild(triggerBtn);
      triggerBtn.focus();
      expect(document.activeElement).toBe(triggerBtn);

      const seenAreas: FakeDomNode[] = [];
      const execCommand = vi.fn<(cmd: string) => boolean>(() => {
        const area = body.childNodes.find((n) => n.tagName === 'TEXTAREA') ?? null;
        if (area) seenAreas.push(area);
        expect(area?.getAttribute('readonly')).toBe('');
        expect(area?.getAttribute('aria-hidden')).toBe('true');
        expect(area?.tabIndex).toBe(-1);
        expect(document.activeElement).toBe(area);
        return true;
      });
      (globalThis.document as unknown as Record<string, unknown>).execCommand = execCommand;

      expect(await copyOrganizationText('Chốt giá Q4')).toBe(true);
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(seenAreas).toHaveLength(1);
      expect(seenAreas[0]?.parentNode).toBeNull();
      expect(document.activeElement).toBe(triggerBtn);

      // Focus is restored and node is removed even when execCommand throws or detaches early.
      const throwingExec = vi.fn<(cmd: string) => boolean>(() => {
        const area = body.childNodes.find((n) => n.tagName === 'TEXTAREA');
        if (area?.parentNode) area.parentNode.removeChild(area);
        throw new Error('execCommand failed');
      });
      (globalThis.document as unknown as Record<string, unknown>).execCommand = throwingExec;
      expect(await copyOrganizationText('Chốt giá Q4')).toBe(false);
      expect(document.activeElement).toBe(triggerBtn);
      expect(body.childNodes.filter((n) => n.tagName === 'TEXTAREA')).toHaveLength(0);

      // Prefers area.remove() when available without double-calling parentNode.removeChild.
      const removeSpy = vi.fn();
      const origCreate = document.createElement.bind(document);
      (document as unknown as { createElement: (tag: string) => FakeDomNode }).createElement = (tag: string) => {
        const node = origCreate(tag) as unknown as FakeDomNode & { remove?: () => void };
        if (tag === 'textarea') {
          node.remove = () => {
            removeSpy();
            node.parentNode?.removeChild(node);
          };
        }
        return node;
      };
      (globalThis.document as unknown as Record<string, unknown>).execCommand = vi.fn().mockReturnValue(true);
      expect(await copyOrganizationText('Via remove()')).toBe(true);
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(triggerBtn);
    } finally {
      if (originalNav) Object.defineProperty(globalThis, 'navigator', originalNav);
      else Reflect.deleteProperty(globalThis, 'navigator');
      await harness.teardownScopedDom();
    }
  });
});

describe('Meeting Organization Workbench mounted StrictMode DOM flows (#9874)', () => {
  const domHarness = createScopedDomHarness(() => {
    rpcState.client.clear();
    rpcState.modules = ['kernel', 'meetings', 'crm', 'projects'];
    rpcState.labelAdd.mockReset();
    rpcState.labelRemove.mockReset();
    rpcState.labelSuggest.mockReset();
    rpcState.linkAdd.mockReset();
    rpcState.linkRemove.mockReset();
    rpcState.partySearch.mockReset();
    rpcState.templateVy.mockReset();
    rpcState.setTemplate.mockReset();
    rpcState.titleSuggest.mockReset();
    rpcState.rename.mockReset();
  });

  const mountedRoots: Root[] = [];
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
    domHarness.installScopedDom();
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
  });

  function stubClipboard(writeText: (text: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

  function mount(initialNode: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    mountedRoots.push(root);
    const render = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpcState.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };
    return { container, render };
  }

  it('MeetingLabels: capacity badge, client-side duplicate block, quick presets, Escape IME guard, 44px targets, and meetingId isolation', async () => {
    const labelsM1: MeetingLabelsData = {
      meetingId: M1,
      labels: [{ id: LABEL_1, label: 'Họp tuần' }],
    };
    const labelsM2: MeetingLabelsData = {
      meetingId: M2,
      labels: [],
    };
    rpcState.client.setQueryData(['meetings', 'label', 'list', { meetingId: M1 }], labelsM1);
    rpcState.client.setQueryData(['meetings', 'label', 'list', { meetingId: M2 }], labelsM2);

    const pendingAdd = createDeferred<{ meetingId: string; labelId: string; label: string; created: boolean }>();
    rpcState.labelAdd.mockImplementationOnce(() => pendingAdd.promise);
    rpcState.labelRemove.mockResolvedValueOnce({ meetingId: M1, labelId: LABEL_1 });

    const { container, render } = mount(<MeetingLabels meetingId={M1} isRecorder />);
    await render();

    expect(container.querySelector('[data-testid="meeting-labels-capacity"]')?.textContent).toBe('1/5');
    const removeBtn = container.querySelector('[aria-label="Bỏ nhãn Họp tuần"]');
    expect(removeBtn?.className).toContain('max-md:min-h-11');
    expect(removeBtn?.className).toContain('max-md:min-w-11');

    // Quick presets exclude existing "Họp tuần" and meet >= 44px phone height.
    const presetButtons = container.querySelectorAll('[data-testid="meeting-label-preset"]');
    expect(presetButtons.length).toBe(VN_SME_QUICK_LABEL_PRESETS.vi.length - 1);
    expect(presetButtons.map((b) => b.textContent)).not.toContain('Họp tuần');
    expect(presetButtons[0]?.className).toContain('max-md:min-h-11');

    // Duplicate label is blocked client-side without calling RPC.
    const form = container.querySelector('form');
    const input = form?.querySelector('input');
    await act(async () => {
      setInputValue(input, '  họp   TUẦN ');
    });
    expect(container.querySelector('[data-testid="meeting-label-duplicate"]')?.textContent).toContain('đã có nhãn');
    await act(async () => {
      submitForm(form);
    });
    expect(rpcState.labelAdd).not.toHaveBeenCalled();

    // Escape respects IME composition and clears when not composing.
    await act(async () => {
      keyDownNode(input, 'Escape', { isComposing: true });
    });
    expect(input?.value).toBe('  họp   TUẦN ');
    await act(async () => {
      keyDownNode(input, 'Escape', { isComposing: false });
    });
    expect(input?.value).toBe('');

    // Remove announces politely.
    await act(async () => {
      clickNode(removeBtn);
      await flushMicrotasks();
    });
    expect(rpcState.labelRemove).toHaveBeenCalledWith({ meetingId: M1, labelId: LABEL_1 });
    expect(container.querySelector('[data-testid="meeting-labels-status"]')?.textContent).toContain('Đã bỏ nhãn Họp tuần');

    // Start preset add on M1, then switch to M2 before it settles: M2 stays clean while invalidation still runs.
    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');
    await act(async () => {
      clickNode(presetButtons[0]);
    });
    expect(rpcState.labelAdd).toHaveBeenCalledWith({ meetingId: M1, label: 'Khách hàng' });

    await render(<MeetingLabels meetingId={M2} isRecorder />);
    expect(container.querySelector('[data-testid="meeting-labels-capacity"]')?.textContent).toBe('0/5');
    expect(container.querySelector('[data-testid="meeting-labels-status"]')?.textContent).toBe('');
    expect(container.querySelector('form')?.querySelector('input')?.value).toBe('');

    await act(async () => {
      pendingAdd.resolve({ meetingId: M1, labelId: LABEL_2, label: 'Khách hàng', created: true });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-labels-status"]')?.textContent).toBe('');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'label', 'list', { meetingId: M1 }] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'list'] });
    invalidateSpy.mockRestore();
  });

  it('MeetingLabelSuggest: guards cross-meeting stale async suggestions and supports capped bulk Add all with partial-success feedback', async () => {
    rpcState.client.setQueryData(['meetings', 'label', 'suggestStatus', { meetingId: M1 }], {
      meetingId: M1,
      enabled: true,
      reason: null,
    });
    rpcState.client.setQueryData(['meetings', 'label', 'list', { meetingId: M1 }], {
      meetingId: M1,
      labels: [
        { id: LABEL_1, label: 'L1' },
        { id: LABEL_2, label: 'L2' },
        { id: LABEL_3, label: 'L3' },
      ],
    });
    rpcState.client.setQueryData(['meetings', 'label', 'suggestStatus', { meetingId: M2 }], {
      meetingId: M2,
      enabled: true,
      reason: null,
    });
    rpcState.client.setQueryData(['meetings', 'label', 'list', { meetingId: M2 }], {
      meetingId: M2,
      labels: [],
    });

    const pendingM1 = createDeferred<LabelSuggestAnswer>();
    rpcState.labelSuggest.mockImplementationOnce(() => pendingM1.promise);

    const { container, render } = mount(<MeetingLabelSuggest meetingId={M1} isRecorder />);
    await render();

    const runBtn = container.querySelector('[data-testid="label-suggest-run"]');
    expect(runBtn?.className).toContain('max-md:min-h-11');

    // Trigger suggest on M1, switch to M2 before it resolves: M1's chips MUST NOT appear on M2.
    await act(async () => {
      clickNode(runBtn);
    });
    await render(<MeetingLabelSuggest meetingId={M2} isRecorder />);
    await act(async () => {
      pendingM1.resolve({ state: 'suggested', errorCode: null, labels: ['Nhãn M1'], dropped: 0 });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="label-suggest-chips"]')).toBeNull();

    // Switch back to M1 (3/5 labels -> 2 slots left) and run suggest returning 3 labels -> bulk accept caps to 2.
    rpcState.labelSuggest.mockResolvedValueOnce({
      state: 'suggested',
      errorCode: null,
      labels: ['Dự án', 'Báo giá', 'Nội bộ'],
      dropped: 0,
    });
    rpcState.labelAdd
      .mockResolvedValueOnce({ meetingId: M1, labelId: 'id-1', label: 'Dự án', created: true })
      .mockRejectedValueOnce(new Error('temporary error'));

    await render(<MeetingLabelSuggest meetingId={M1} isRecorder />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="label-suggest-run"]'));
      await flushMicrotasks();
    });

    const addAllBtn = container.querySelector('[data-testid="label-suggest-add-all"]');
    expect(addAllBtn).not.toBeNull();
    expect(addAllBtn?.className).toContain('min-h-11');
    expect(addAllBtn?.textContent).toContain('2');
    expect(container.querySelector('[data-testid="label-suggest-capacity-note"]')?.textContent).toContain('2');

    await act(async () => {
      clickNode(addAllBtn);
      await flushMicrotasks();
    });

    // Only 2 RPC calls (capped to remaining capacity 2), 1 succeeded and 1 failed -> partial status announced.
    expect(rpcState.labelAdd).toHaveBeenCalledTimes(2);
    expect(rpcState.labelAdd).toHaveBeenNthCalledWith(1, { meetingId: M1, label: 'Dự án' });
    expect(rpcState.labelAdd).toHaveBeenNthCalledWith(2, { meetingId: M1, label: 'Báo giá' });
    expect(container.querySelector('[data-testid="label-suggest-bulk-status"]')?.textContent).toContain('1');
    // Focus moved to dismiss button while remaining chips stay.
    expect(document.activeElement).toBe(container.querySelector('[data-testid="label-suggest-dismiss"]'));
  });

  it('MeetingLinks: deal deduplication, AddParty search/empty/Escape/already-linked, Suggested dismiss, 1-click Copy, and meetingId reset', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    stubClipboard(writeText);

    const m1Links: MeetingLink[] = [
      { id: LINK_1, meetingId: M1, kind: 'party', targetId: PARTY_1, label: 'Công ty Acme', createdBy: 'u1', createdAt: '2026-12-18T00:00:00.000Z' },
      { id: LINK_2, meetingId: M1, kind: 'party', targetId: PARTY_2, label: 'Công ty Hoa Sen', createdBy: 'u1', createdAt: '2026-12-18T00:00:00.000Z' },
      { id: LINK_3, meetingId: M1, kind: 'project', targetId: PROJECT_1, label: null, createdBy: 'u1', createdAt: '2026-12-18T00:00:00.000Z' },
    ];
    rpcState.client.setQueryData(['meetings', 'links', 'list', { meetingId: M1 }], m1Links);
    rpcState.client.setQueryData(['meetings', 'links', 'list', { meetingId: M2 }], []);
    rpcState.client.setQueryData(['projects', 'get', { id: PROJECT_1 }], { id: PROJECT_1, name: 'Triển khai ERP' });
    rpcState.client.setQueryData(['crm', 'deals', 'byParty', { partyId: PARTY_1 }], [
      { id: DEAL_1, title: 'Gói kế toán', partyName: 'Công ty Acme' },
    ]);
    rpcState.client.setQueryData(['crm', 'deals', 'byParty', { partyId: PARTY_2 }], [
      { id: DEAL_1, title: 'Gói kế toán', partyName: 'Công ty Acme' },
      { id: DEAL_2, title: 'Gói ERP', partyName: 'Công ty Hoa Sen' },
    ]);
    rpcState.client.setQueryData(['meetings', 'links', 'suggest', { meetingId: M1 }], {
      tainted: true,
      ai: 'off',
      parties: [
        { partyId: PARTY_1, name: 'Công ty Acme', mentions: 2, invited: true },
        { partyId: PARTY_3, name: 'Công ty Minh Anh', mentions: 1, invited: false },
      ],
      deals: [{ dealId: DEAL_2, title: 'Gói ERP', partyId: PARTY_2, partyName: 'Công ty Hoa Sen', invited: false }],
    });
    rpcState.client.setQueryData(['meetings', 'links', 'suggest', { meetingId: M2 }], {
      tainted: true,
      ai: 'off',
      parties: [],
      deals: [],
    });

    const { container, render } = mount(<MeetingLinks meetingId={M1} isRecorder />);
    await render();

    // Deals are deduplicated across PARTY_1 and PARTY_2 (2 deals + 1 placeholder = 3 options).
    const dealSelect = container.querySelector('[data-testid="link-deal"]');
    expect(dealSelect?.querySelectorAll('option')).toHaveLength(3);
    await act(async () => {
      setSelectValue(dealSelect, DEAL_2);
    });
    expect(dealSelect?.value).toBe(DEAL_2);

    // Suggested filters out already-linked PARTY_1 client-side and supports Dismiss.
    expect(container.querySelectorAll('[data-testid="suggested-party"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="suggested-party"]')?.textContent).toContain('Công ty Minh Anh');
    const dismissSuggested = container.querySelector('[data-testid="suggested-links-dismiss"]');
    expect(dismissSuggested?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(dismissSuggested);
    });
    expect(container.querySelector('[data-testid="suggested-links"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-links-status"]')?.textContent).toContain('Đã ẩn gợi ý');

    // 1-click Copy Linked Context copies UUID-free summary with resolved project name.
    const copyBtn = container.querySelector('[data-testid="meeting-links-copy"]');
    expect(copyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]?.[0] ?? '';
    expect(copied).toContain('Công ty Acme');
    expect(copied).toContain('Triển khai ERP');
    expect(copied).not.toContain(PROJECT_1);
    expect(container.querySelector('[data-testid="meeting-links-status"]')?.textContent).toContain('Đã sao chép');

    // AddParty: loading state, already-linked badge, empty search state, and Escape clear.
    vi.useFakeTimers();
    const pendingSearch = createDeferred<Array<{ id: string; name: string }>>();
    rpcState.partySearch.mockImplementationOnce(() => pendingSearch.promise);

    const searchInput = container.querySelector('[data-testid="link-party-search"]');
    await act(async () => {
      setInputValue(searchInput, 'Ac');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="link-party-loading"]')).not.toBeNull();

    await act(async () => {
      pendingSearch.resolve([
        { id: PARTY_1, name: 'Công ty Acme' },
        { id: PARTY_3, name: 'Công ty Minh Anh' },
      ]);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="link-party-already-linked"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="link-party-hit"]')).toHaveLength(2);

    // Empty search result shows empty state.
    rpcState.partySearch.mockResolvedValueOnce([]);
    await act(async () => {
      setInputValue(searchInput, 'Không tồn tại');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="link-party-empty"]')).not.toBeNull();

    // Escape clears search input (guarded by isImeComposing).
    await act(async () => {
      keyDownNode(searchInput, 'Escape', { isComposing: true });
    });
    expect(searchInput?.value).toBe('Không tồn tại');
    await act(async () => {
      keyDownNode(searchInput, 'Escape', { isComposing: false });
    });
    expect(searchInput?.value).toBe('');
    vi.useRealTimers();

    // Switching meetingId resets search input, deal selection, error, and dismissed state.
    await act(async () => {
      setInputValue(searchInput, 'Giữ tạm');
    });
    await render(<MeetingLinks meetingId={M2} isRecorder />);
    expect(container.querySelector('[data-testid="link-party-search"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="meeting-links-copy"]')).toBeNull();
  });

  it('MeetingTemplateSuggest: dismisses code and Vy banners with focus return and isolates stale Vy response across meetingId switch', async () => {
    const templatePicker = document.createElement('select') as unknown as FakeDomNode;
    templatePicker.setAttribute('data-minutes-template-select', '');
    document.body.appendChild(templatePicker as unknown as Node);

    const codeSuggested: TemplateSuggestion = { meetingId: M1, state: 'suggested', template: 'customer', reasons: ['deal'] };
    const codeUnknownM1: TemplateSuggestion = { meetingId: M1, state: 'unknown', template: null, reasons: [] };
    const codeUnknownM2: TemplateSuggestion = { meetingId: M2, state: 'unknown', template: null, reasons: [] };

    rpcState.client.setQueryData(['meetings', 'templateSuggest', 'suggest', { meetingId: M1 }], codeSuggested);
    rpcState.client.setQueryData(['meetings', 'templateSuggest', 'suggest', { meetingId: M2 }], codeUnknownM2);
    rpcState.client.setQueryData(['meetings', 'templateSuggest', 'status', { meetingId: M2 }], {
      meetingId: M2,
      enabled: true,
      reason: null,
    });

    const { container, render } = mount(
      <MeetingTemplateSuggest meetingId={M1} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );
    await render();

    // Code suggestion dismiss button has no data-testid (preserving existing test contract), >= 44px touch target, and returns focus to the template select.
    const dismissCode = container.querySelector('[data-dismiss="template-suggest-code"]');
    expect(dismissCode).not.toBeNull();
    expect(dismissCode?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="template-suggest-take"]')?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(dismissCode);
    });
    await flushRaf();
    expect(container.querySelector('[data-testid="template-suggest"]')).toBeNull();
    expect(document.activeElement).toBe(templatePicker);

    // Switch to M1 unknown state, trigger Vy suggestion, switch to M2 before it resolves: M1's Vy suggestion never appears on M2.
    rpcState.client.setQueryData(['meetings', 'templateSuggest', 'suggest', { meetingId: M1 }], codeUnknownM1);
    rpcState.client.setQueryData(['meetings', 'templateSuggest', 'status', { meetingId: M1 }], {
      meetingId: M1,
      enabled: true,
      reason: null,
    });
    await render(
      <MeetingTemplateSuggest meetingId={M2} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );
    await render(
      <MeetingTemplateSuggest meetingId={M1} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );

    const pendingVy = createDeferred<TemplateVyAnswer>();
    rpcState.templateVy.mockImplementationOnce(() => pendingVy.promise);

    const askVyBtn = container.querySelector('[data-testid="template-suggest-vy"]');
    expect(askVyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(askVyBtn);
    });
    await render(
      <MeetingTemplateSuggest meetingId={M2} isRecorder hasTranscript template="general" onJump={() => undefined} />,
    );
    await act(async () => {
      pendingVy.resolve({ state: 'suggested', errorCode: null, template: 'supplier', reason: 'Giao hàng.', seconds: 65, dropped: 0 });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="template-suggest-vy-answer"]')).toBeNull();

    // On M2, Vy result renders Dismiss button which hides result and returns focus to template-suggest-vy.
    rpcState.templateVy.mockResolvedValueOnce({
      state: 'suggested',
      errorCode: null,
      template: 'customer',
      reason: 'Khách hỏi báo giá.',
      seconds: 90,
      dropped: 0,
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="template-suggest-vy"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="template-suggest-vy-take"]')?.className).toContain('max-md:min-h-11');
    const dismissVy = container.querySelector('[data-testid="template-suggest-vy-dismiss"]');
    expect(dismissVy?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(dismissVy);
    });
    await flushRaf();
    expect(container.querySelector('[data-testid="template-suggest-vy-answer"]')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[data-testid="template-suggest-vy"]'));

    document.body.removeChild(templatePicker as unknown as Node);
  });

  it('MeetingTitleSuggest: 1-click candidate copy, Escape dismiss with focus return, 44px targets, and cross-meeting isolation', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    stubClipboard(writeText);

    rpcState.client.setQueryData(['meetings', 'title', 'status', { meetingId: M1 }], {
      meetingId: M1,
      enabled: true,
      reason: null,
    });
    rpcState.client.setQueryData(['meetings', 'title', 'status', { meetingId: M2 }], {
      meetingId: M2,
      enabled: true,
      reason: null,
    });

    const pendingM1 = createDeferred<TitleAnswer>();
    rpcState.titleSuggest.mockImplementationOnce(() => pendingM1.promise);

    const { container, render } = mount(<MeetingTitleSuggest meetingId={M1} isRecorder hasTranscript />);
    await render();

    const runBtn = container.querySelector('[data-testid="title-suggest-run"]');
    expect(runBtn?.className).toContain('max-md:min-h-11');

    // Start title suggest on M1, switch to M2 before it resolves: M1's titles never leak onto M2.
    await act(async () => {
      clickNode(runBtn);
    });
    await render(<MeetingTitleSuggest meetingId={M2} isRecorder hasTranscript />);
    await act(async () => {
      pendingM1.resolve({ state: 'suggested', errorCode: null, titles: ['Tên riêng của M1'], dropped: 0 });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="title-candidates"]')).toBeNull();

    // On M2, suggest titles, copy one (scrubbing raw UUID), and dismiss with Escape returning focus to run button.
    rpcState.titleSuggest.mockResolvedValueOnce({
      state: 'suggested',
      errorCode: null,
      titles: [`Chốt báo giá Q4 (${M2})`, 'Họp giao hàng tháng 12'],
      dropped: 0,
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="title-suggest-run"]'));
      await flushMicrotasks();
    });

    const pickBtn = container.querySelector('[data-testid="title-pick"]');
    const copyBtn = container.querySelector('[data-testid="title-copy"]');
    const dismissBtn = container.querySelector('[data-testid="title-dismiss"]');
    expect(pickBtn?.className).toContain('max-md:min-h-11');
    expect(copyBtn?.className).toContain('max-md:min-h-11');
    expect(dismissBtn?.className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledWith('Chốt báo giá Q4');
    expect(container.querySelector('[data-testid="title-copy-status"]')?.textContent).toContain('Đã sao chép');

    // Escape ignores IME composition and dismisses when not composing, returning focus to title-suggest-run.
    const candidatesBox = container.querySelector('[data-testid="title-candidates"]');
    await act(async () => {
      keyDownNode(candidatesBox, 'Escape', { isComposing: true });
    });
    expect(container.querySelector('[data-testid="title-candidates"]')).not.toBeNull();
    await act(async () => {
      keyDownNode(candidatesBox, 'Escape', { isComposing: false });
    });
    expect(container.querySelector('[data-testid="title-candidates"]')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[data-testid="title-suggest-run"]'));
  });
});

describe('Meeting Organization Workbench i18n parity and brand safety (#9874)', () => {
  it('maintains 100% VI/EN key parity and obeys brand/copy guardrails across all 5 workbench sub-objects', () => {
    const sections = [
      ['labels', en.meetings.labels.workbench, viMessages.meetings.labels.workbench],
      ['labelSuggest', en.meetings.labelSuggest.workbench, viMessages.meetings.labelSuggest.workbench],
      ['links', en.meetings.links.workbench, viMessages.meetings.links.workbench],
      ['templateSuggest', en.meetings.templateSuggest.workbench, viMessages.meetings.templateSuggest.workbench],
      ['titleSuggest', en.meetings.titleSuggest.workbench, viMessages.meetings.titleSuggest.workbench],
    ] as const;

    const forbiddenCoworker = /(?<![\p{L}\p{N}_])(Vy|Ly)(?![\p{L}\p{N}_])/u;
    const forbiddenPlaceholder = /\{(gm|finance|sales|marketing|system)\}/;
    const forbiddenEmDash = /\u2014/;

    for (const [name, enSection, viSection] of sections) {
      const enEntries = flattenKeys(enSection).sort(([a], [b]) => a.localeCompare(b));
      const viEntries = flattenKeys(viSection).sort(([a], [b]) => a.localeCompare(b));
      expect(enEntries.map(([k]) => k), name).toEqual(viEntries.map(([k]) => k));

      for (const [key, value] of [...enEntries, ...viEntries]) {
        expect(value.trim().length, `${name}.${key}`).toBeGreaterThan(0);
        expect(value, `${name}.${key}`).not.toMatch(forbiddenCoworker);
        expect(value, `${name}.${key}`).not.toMatch(forbiddenPlaceholder);
        expect(value, `${name}.${key}`).not.toMatch(forbiddenEmDash);
      }
      for (const [key, value] of viEntries) {
        expect(value.length, `vi ${name}.${key}`).toBeLessThanOrEqual(140);
      }
    }
  });
});
