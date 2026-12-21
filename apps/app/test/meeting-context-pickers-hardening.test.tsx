// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of the meeting context pickers (#10967): canonical UUIDs, party/deal reconciliation, label sanitizing,
// visible load errors and useId()-scoped DOM ids.
import { act, useState } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PARTY_A = '00000000-0000-4000-8000-00000000a001';
const PARTY_B = '00000000-0000-4000-8000-00000000b002';
const DEAL_A = '00000000-0000-4000-8000-00000000d001';
const PROJECT = '00000000-0000-4000-8000-00000000c001';

// The pickers component never queries here (the data prop is static), but its api module reads window.location at load.
vi.mock('../src/lib/api.ts', () => ({ orpc: {} }));
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: [], aiEnabled: false }) }));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingContextPickers, meetingContextPayload, normalizePrefillId, reconcilePartyChange, sanitizeContextLabel } = await import(
  '../src/components/meeting-context-pickers.tsx'
);
type Value = import('../src/components/meeting-context-pickers.tsx').MeetingContextValue;
type Option = import('../src/components/meeting-context-pickers.tsx').MeetingContextOption;

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  for (const opt of node.querySelectorAll('option')) opt.selected = opt.value === nextValue;
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

describe('normalizePrefillId', () => {
  it('strips zero-width, BOM, bidi and control characters and lowercases a valid UUID', () => {
    expect(normalizePrefillId(`\u200B${PROJECT.toUpperCase()}\uFEFF`)).toBe(PROJECT);
    expect(normalizePrefillId(`\u202E${PROJECT}\n`)).toBe(PROJECT);
    expect(normalizePrefillId(`  ${PROJECT}\t`)).toBe(PROJECT);
  });

  it('returns empty for malformed, empty or non-string input', () => {
    expect(normalizePrefillId('not-a-uuid')).toBe('');
    expect(normalizePrefillId('\u200B')).toBe('');
    expect(normalizePrefillId(undefined)).toBe('');
    expect(normalizePrefillId(null)).toBe('');
  });
});

describe('meetingContextPayload', () => {
  it('submits canonical lowercase ids only for visible pickers', () => {
    const value: Value = { projectId: PROJECT.toUpperCase(), partyId: `\u200B${PARTY_A}`, dealId: 'bad' };
    expect(meetingContextPayload(value, { projectsVisible: true, partiesVisible: true, dealsVisible: true })).toEqual({
      projectId: PROJECT,
      partyId: PARTY_A,
    });
    expect(meetingContextPayload(value, { projectsVisible: false, partiesVisible: true, dealsVisible: true })).toEqual({ partyId: PARTY_A });
  });
});

describe('sanitizeContextLabel', () => {
  it('removes bidi overrides, zero-width chars, lone surrogates and folds newlines and control chars', () => {
    expect(sanitizeContextLabel('Công\u202Ety\u200B ABC')).toBe('Côngty ABC');
    expect(sanitizeContextLabel('Dòng 1\nDòng 2\u0007')).toBe('Dòng 1 Dòng 2');
    expect(sanitizeContextLabel('Tên\uD800 lỗi')).toBe('Tên lỗi');
  });

  it('NFC-normalizes Vietnamese text and returns empty for invisible-only names', () => {
    const decomposed = 'Vie\u0302\u0323t'; // "Việt" written with combining marks
    expect(sanitizeContextLabel(decomposed)).toBe('Việt'.normalize('NFC'));
    expect(sanitizeContextLabel(decomposed).length).toBe(4);
    expect(sanitizeContextLabel('\u200B\u202E \n')).toBe('');
    expect(sanitizeContextLabel(42)).toBe('');
  });

  it('bounds very long labels by code point', () => {
    const out = sanitizeContextLabel('😀'.repeat(500));
    expect(Array.from(out).length).toBeLessThanOrEqual(160);
    expect(out.endsWith('…')).toBe(true);
  });
});

describe('reconcilePartyChange', () => {
  const deals: Option[] = [{ id: DEAL_A, label: 'Deal A', partyId: PARTY_A }];
  const prev: Value = { projectId: '', partyId: PARTY_A, dealId: DEAL_A };

  it('clears a deal that belongs to another customer', () => {
    expect(reconcilePartyChange(prev, PARTY_B, deals)).toEqual({ projectId: '', partyId: PARTY_B, dealId: '' });
  });

  it('keeps the deal when the customer matches (case-insensitively), is cleared, or the deal party is unknown', () => {
    expect(reconcilePartyChange(prev, PARTY_A.toUpperCase(), deals).dealId).toBe(DEAL_A);
    expect(reconcilePartyChange(prev, '', deals)).toEqual({ projectId: '', partyId: '', dealId: DEAL_A });
    expect(reconcilePartyChange(prev, PARTY_B, [{ id: DEAL_A, label: 'Deal A' }]).dealId).toBe(DEAL_A);
  });
});

describe('MeetingContextPickers (mounted)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mount(
    initial: Value,
    data: Parameters<typeof MeetingContextPickers>[0]['data'],
    opts: { idPrefix?: string; twice?: boolean; lockedHint?: string | null } = {},
  ): Promise<{ container: FakeDomNode; latest: () => Value }> {
    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    let current = initial;
    function Harness() {
      const [value, setValue] = useState<Value>(initial);
      current = value;
      const prefix = opts.idPrefix ?? 'record-context';
      return (
        <>
          <MeetingContextPickers value={value} onChange={setValue} data={data} idPrefix={prefix} lockedHint={opts.lockedHint ?? null} />
          {opts.twice ? <MeetingContextPickers value={value} onChange={setValue} data={data} idPrefix={prefix} /> : null}
        </>
      );
    }
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <Harness />
        </IntlProvider>,
      );
    });
    return { container, latest: () => current };
  }

  const baseData = {
    projectsVisible: true,
    partiesVisible: true,
    dealsVisible: true,
    projects: [{ id: PROJECT, label: 'Dự án X' }],
    parties: [
      { id: PARTY_A, label: 'Khách A' },
      { id: PARTY_B, label: 'Khách B' },
    ],
    deals: [{ id: DEAL_A, label: 'Deal A', partyId: PARTY_A }],
  };

  it('matches an uppercase value against lowercase options instead of showing None', async () => {
    const { container } = await mount({ projectId: PROJECT.toUpperCase(), partyId: '', dealId: '' }, baseData);
    expect(container.querySelector('[data-testid="record-context-project"]')?.value).toBe(PROJECT);
  });

  it('clears an incompatible deal when the customer changes', async () => {
    const { container, latest } = await mount({ projectId: '', partyId: PARTY_A, dealId: DEAL_A }, baseData);
    const party = container.querySelector('[data-testid="record-context-party"]')!;
    await act(async () => {
      setSelectValue(party, PARTY_B);
    });
    expect(latest()).toEqual({ projectId: '', partyId: PARTY_B, dealId: '' });
  });

  it('scopes ids with useId so two mounted instances never collide, and wires the hint via aria-describedby', async () => {
    const { container } = await mount({ projectId: '', partyId: '', dealId: '' }, baseData, { twice: true, lockedHint: 'Đang khóa' });
    const selects = container.querySelectorAll('[data-testid="record-context-project"]');
    expect(selects.length).toBe(2);
    const [first, second] = selects;
    const firstId = first!.getAttribute('id') ?? '';
    const secondId = second!.getAttribute('id') ?? '';
    expect(firstId).not.toBe('');
    expect(firstId).not.toBe(secondId);
    expect(firstId).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(container.querySelector(`label[for="${firstId}"]`)).not.toBeNull();
    const hintId = first!.getAttribute('aria-describedby') ?? '';
    const hint = container.querySelector(`#${hintId}`);
    expect(hint?.textContent).toBe('Đang khóa');
    expect(first!.className).toContain('max-md:min-h-11');
  });

  it('sanitizes the id prefix', async () => {
    const { container } = await mount({ projectId: '', partyId: '', dealId: '' }, baseData, { idPrefix: 'new meeting ctx' });
    const select = container.querySelector('[data-testid="newmeetingctx-project"]');
    expect(select).not.toBeNull();
    expect(select!.getAttribute('id') ?? '').toMatch(/^new-meeting-ctx-[A-Za-z0-9_-]+-project$/);
  });

  it('shows a polite inline notice for a non-MODULE_OFF list failure and links it to the select', async () => {
    const { container } = await mount({ projectId: '', partyId: '', dealId: '' }, { ...baseData, partiesFailed: true });
    const notice = container.querySelector('[data-testid="record-context-party-error"]');
    expect(notice).not.toBeNull();
    expect(notice!.getAttribute('role')).toBe('status');
    expect(notice!.getAttribute('aria-live')).toBe('polite');
    expect(notice!.textContent).toBe('Chưa tải được danh sách này. Bạn vẫn có thể ghi âm và gắn ngữ cảnh sau.');
    const party = container.querySelector('[data-testid="record-context-party"]')!;
    expect((party.getAttribute('aria-describedby') ?? '').split(' ')).toContain(notice!.getAttribute('id'));
    expect(container.querySelector('[data-testid="record-context-project-error"]')).toBeNull();
  });

  it('renders nothing when every picker is hidden', async () => {
    const { container } = await mount(
      { projectId: '', partyId: '', dealId: '' },
      { ...baseData, projectsVisible: false, partiesVisible: false, dealsVisible: false },
    );
    expect(container.querySelector('[data-testid="record-context-section"]')).toBeNull();
  });
});
