// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated cross-feature regression, XSS/redaction, decimal.js money, bilingual VI/EN i18n parity,
// 375px mobile touch-target/a11y, and 100% AI-off QA suite for eSign Waves 40 and 41 (Wave 42F, Slice 132, #12411).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, createElement as h, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignAuditTimelinePanel } from '../src/components/sign/SignAuditTimelinePanel.tsx';
import { SignEnvelopeRecoveryBanner } from '../src/components/sign/SignEnvelopeRecoveryBanner.tsx';
import { SignPostSignReceiptCard } from '../src/components/sign/SignPostSignReceiptCard.tsx';
import { SignSendPreflightChecklist } from '../src/components/sign/SignSendPreflightChecklist.tsx';
import { SignTemplateVariablePreviewCard } from '../src/components/sign/SignTemplateVariablePreviewCard.tsx';
import {
  AUDIT_TIMELINE_CATEGORIES,
  computeAuditTimelineCounts,
  filterAuditTimeline,
  formatAuditTimelineSummary,
  sanitizeAuditSummaryText,
  type SignAuditTimelineEvent,
} from '../src/features/sign/audit-timeline-filter.ts';
import {
  ENVELOPE_QUICK_VIEWS,
  computeEnvelopeQuickViewCounts,
  filterEnvelopesByQuickView,
  parseEnvelopeQuickViewParam,
} from '../src/features/sign/envelope-quick-views.ts';
import {
  RECOVERY_DRAFT_TITLE_MAX_LENGTH,
  buildRecoveryContext,
  buildRecoveryDraftInput,
  isEnvelopeRecoverable,
  type EnvelopeRecoverySignerLike,
} from '../src/features/sign/envelope-recovery.ts';
import {
  buildPostSignReceiptModel,
  formatPostSignReceiptTimestamp,
} from '../src/features/sign/post-sign-receipt.ts';
import {
  buildSendPreflightChecks,
  formatPreflightVndAmount,
  planSendPreflightJump,
} from '../src/features/sign/send-preflight.ts';
import {
  INITIAL_SIGN_NAV_CHORD_STATE,
  SIGN_NAV_CHORD_TIMEOUT_MS,
  isEditableKeyboardTarget,
  resolveSignNavShortcut,
  type SignNavKeyboardEventLike,
} from '../src/features/sign/sign-nav-shortcuts.ts';
import {
  alignFields,
  duplicateFieldWithinBounds,
  matchFieldWidth,
  matchStudioFieldShortcut,
  nudgeFieldGroupWithinBounds,
  nudgeFieldWithinBounds,
  type StudioFieldGeometryItem,
} from '../src/features/sign/studio-field-geometry.ts';
import {
  buildSampleVariableValues,
  detectMalformedTemplateTags,
  extractTemplateVariables,
  renderTemplatePreviewText,
  validateTemplateVariableValues,
} from '../src/features/sign/template-variable-preview.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import type {
  SignEnvelopeSummary,
  SignObligationRenewalListItem,
  SignRadarDepositItem,
} from '../src/lib/sign-api.ts';
import {
  DEFAULT_ROLLUP_TIME_ZONE,
  computeSignHomeMonthlyValueRollup,
  computeSignMonthlyValueRollup,
  normalizeSignRollupCurrency,
} from '../src/lib/sign-monthly-value-rollup.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  queryClient: {},
  client: {},
  clientForOrg: () => ({}),
  orglessClient: {},
  getCurrentOrg: () => 'acme',
  errorMessage: (e: unknown) => String(e),
  isStepUpRequired: () => false,
  apiFetch: vi.fn(),
  fetchFile: vi.fn(),
  uploadFiles: vi.fn(),
}));

vi.mock('@ludy/ui/components/dialog', () => {
  type DialogProps = Record<string, unknown> & { children?: ReactNode; open?: boolean };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: DialogProps) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', { role: 'dialog' }, children) : null,
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      showCloseButton: _showCloseButton,
      finalFocus: _finalFocus,
      ...rest
    }: DialogProps) => h('div', rest, children),
    DialogHeader: pass('div'),
    DialogFooter: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
  };
});

const { SignMonthlyValueStrip } = await import('../src/components/sign/SignMonthlyValueStrip.tsx');
const { SignShortcutsDialog, SignShortcutsLegend } = await import(
  '../src/components/sign/SignShortcutsDialog.tsx'
);

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const NOW_MS = Date.parse('2026-12-23T12:00:00.000Z');
const HOUR_MS = 3_600_000;
const APP_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

function isoOffset(hoursFromNow: number): string {
  return new Date(NOW_MS + hoursFromNow * HOUR_MS).toISOString();
}

function renderLocale(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    h(IntlProvider, { locale, messages: catalog(locale), timeZone: 'Asia/Ho_Chi_Minh', children: element }),
  );
}

interface MockDomTarget {
  tagName: string;
  isContentEditable?: boolean;
  contentEditable?: string;
  open?: boolean;
  attrs?: Record<string, string>;
  parentElement?: MockDomTarget | null;
  getAttribute: (name: string) => string | null;
}

function makeTarget(opts: {
  tagName: string;
  isContentEditable?: boolean;
  contentEditable?: string;
  open?: boolean;
  attrs?: Record<string, string>;
  parentElement?: MockDomTarget | null;
}): MockDomTarget {
  const attrs = opts.attrs ?? {};
  return {
    tagName: opts.tagName,
    ...(opts.isContentEditable !== undefined ? { isContentEditable: opts.isContentEditable } : {}),
    ...(opts.contentEditable !== undefined ? { contentEditable: opts.contentEditable } : {}),
    ...(opts.open !== undefined ? { open: opts.open } : {}),
    parentElement: opts.parentElement ?? null,
    getAttribute: (name: string) => (Object.hasOwn(attrs, name) ? (attrs[name] ?? null) : null),
  };
}

function makeEnvelope(overrides: Partial<SignEnvelopeSummary> = {}): SignEnvelopeSummary {
  return {
    id: overrides.id ?? 'env-1',
    title: overrides.title ?? 'Hợp đồng dịch vụ 2026',
    status: overrides.status ?? 'sent',
    routingMode: overrides.routingMode ?? 'sequential',
    sourceKind: overrides.sourceKind ?? 'standalone',
    sourceId: overrides.sourceId ?? null,
    sourceFileId: overrides.sourceFileId ?? 'file-1',
    inspectStatus: overrides.inspectStatus ?? 'passed',
    sealStatus: overrides.sealStatus ?? null,
    certificateCode: overrides.certificateCode ?? null,
    pageCount: overrides.pageCount ?? 2,
    expiresAt: overrides.expiresAt !== undefined ? overrides.expiresAt : isoOffset(120),
    sentAt: overrides.sentAt !== undefined ? overrides.sentAt : isoOffset(-10),
    completedAt: overrides.completedAt ?? null,
    voidedAt: overrides.voidedAt ?? null,
    expiredAt: overrides.expiredAt ?? null,
    version: overrides.version ?? 1,
    createdBy: overrides.createdBy ?? 'user-1',
    createdAt: overrides.createdAt ?? isoOffset(-12),
    updatedAt: overrides.updatedAt ?? isoOffset(-10),
    signerSummary: overrides.signerSummary ?? { total: 1, signed: 0, waitingForMe: false },
    ...overrides,
  };
}

function makeRenewal(overrides: {
  id: string;
  status: SignEnvelopeSummary['status'];
  sourceKind?: SignObligationRenewalListItem['envelope']['sourceKind'];
  completedAt?: string | null;
  contractValue: string | null;
  currency: string;
  obligationStatus?: SignObligationRenewalListItem['obligation']['status'];
}): SignObligationRenewalListItem {
  return {
    envelope: {
      id: overrides.id,
      title: `Hợp đồng ${overrides.id}`,
      status: overrides.status,
      routingMode: 'parallel',
      sourceKind: overrides.sourceKind ?? 'standalone',
      sourceId: null,
      sourceFileId: '01900000-0000-7000-8000-000000000201',
      inspectStatus: 'passed',
      sealStatus: overrides.status === 'completed' ? 'sealed' : null,
      certificateCode: null,
      pageCount: 2,
      expiresAt: null,
      sentAt: '2026-12-01T01:00:00.000Z',
      completedAt: overrides.completedAt ?? null,
      voidedAt: null,
      expiredAt: null,
      version: 1,
      createdBy: '01900000-0000-7000-8000-000000000301',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T01:00:00.000Z',
      signerSummary: { total: 1, signed: overrides.status === 'completed' ? 1 : 0, waitingForMe: false },
    },
    obligation: {
      id: `obl-${overrides.id}`,
      orgId: '01900000-0000-7000-8000-000000000501',
      envelopeId: overrides.id,
      status: overrides.obligationStatus ?? 'confirmed',
      counterpartyName: 'Công ty TNHH Bình An',
      effectiveDate: '2026-12-01',
      expiryDate: '2027-12-01',
      renewalNoticeDays: 30,
      autoRenew: false,
      contractValue: overrides.contractValue,
      currency: overrides.currency,
      obligations: [],
      proposal: null,
      promptVersion: null,
      confirmedBy: '01900000-0000-7000-8000-000000000301',
      confirmedAt: '2026-12-02T00:00:00.000Z',
      createdBy: '01900000-0000-7000-8000-000000000301',
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
    },
    renewalNoticeDate: '2027-11-01',
    daysUntilNotice: 300,
    daysUntilExpiry: 330,
    pendingObligationCount: 0,
    overdueObligationCount: 0,
    nextObligationDueDate: null,
  };
}

function makeDeposit(overrides: {
  envelopeId: string;
  amount: string;
  currency: string;
}): SignRadarDepositItem {
  return {
    envelopeId: overrides.envelopeId,
    title: `Đặt cọc ${overrides.envelopeId}`,
    amount: overrides.amount,
    currency: overrides.currency,
    memoToken: 'CK-QA2026',
    dueDays: 5,
    dueDate: '2026-12-20',
    daysUntilDue: 5,
    completedAt: '2026-12-05T00:00:00.000Z',
    signerNoticeAt: null,
    financeBankAccount: '1121',
    signerName: 'Nguyễn Văn An',
  };
}

function extractButtonOpeningTags(html: string): string[] {
  return html.match(/<button\b[^>]*>/g) ?? [];
}

function readNestedRecord(root: unknown, dotPath: string): Record<string, unknown> {
  let cursor: unknown = root;
  for (const segment of dotPath.split('.')) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, segment)) {
      throw new Error(`Missing i18n subtree path: ${dotPath} (stopped at ${segment})`);
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (!cursor || typeof cursor !== 'object') {
    throw new Error(`Expected object at i18n subtree path: ${dotPath}`);
  }
  return cursor as Record<string, unknown>;
}

function flattenLeaves(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const [key, val] of Object.entries(obj)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      Object.assign(out, flattenLeaves(val as Record<string, unknown>, nextKey));
    } else if (typeof val === 'string') {
      out[nextKey] = val;
    } else {
      throw new Error(`Unexpected non-string i18n leaf at ${nextKey}`);
    }
  }
  return out;
}

function extractIcuPlaceholders(message: string): string[] {
  const matches = [...message.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1] ?? '');
  return [...new Set(matches)].sort();
}

describe('Wave 42F QA (1): Power-user shortcuts & Studio geometry boundary isolation (#12411)', () => {
  const navKeysToBlock: readonly string[] = ['n', 'N', '/', '?', 'g', 'e', 't', 'r'];

  it('strictly suppresses nav shortcuts inside inputs, textareas, selects, ARIA textboxes, and contenteditable variants', () => {
    const ceAttrParent = makeTarget({ tagName: 'DIV', attrs: { contenteditable: 'true' } });
    const cePlaintextParent = makeTarget({ tagName: 'DIV', attrs: { contenteditable: 'plaintext-only' } });
    const ceEmptyAttrParent = makeTarget({ tagName: 'DIV', attrs: { contenteditable: '' } });

    const editableTargets: readonly MockDomTarget[] = [
      makeTarget({ tagName: 'INPUT' }),
      makeTarget({ tagName: 'TEXTAREA' }),
      makeTarget({ tagName: 'SELECT' }),
      makeTarget({ tagName: 'DIV', attrs: { role: 'textbox' } }),
      makeTarget({ tagName: 'DIV', attrs: { role: 'combobox' } }),
      makeTarget({ tagName: 'DIV', attrs: { role: 'searchbox' } }),
      makeTarget({ tagName: 'DIV', isContentEditable: true }),
      makeTarget({ tagName: 'DIV', contentEditable: 'true' }),
      makeTarget({ tagName: 'DIV', contentEditable: 'plaintext-only' }),
      makeTarget({ tagName: 'SPAN', parentElement: ceAttrParent }),
      makeTarget({ tagName: 'SPAN', parentElement: cePlaintextParent }),
      makeTarget({ tagName: 'SPAN', parentElement: ceEmptyAttrParent }),
    ];

    for (const target of editableTargets) {
      expect(isEditableKeyboardTarget(target as unknown as EventTarget)).toBe(true);
      for (const key of navKeysToBlock) {
        const res = resolveSignNavShortcut(
          { key, target: target as unknown as EventTarget },
          { pendingPrefix: 'g', prefixAtMs: NOW_MS },
          { nowMs: NOW_MS + 100 },
        );
        expect(res.action).toBeNull();
        expect(res.consumed).toBe(false);
        expect(res.nextChord).toEqual(INITIAL_SIGN_NAV_CHORD_STATE);
      }
    }

    // Nested contenteditable="false" inside editable parent isolates non-editable islands cleanly.
    const nonEditableChild = makeTarget({
      tagName: 'BUTTON',
      attrs: { contenteditable: 'false' },
      parentElement: ceAttrParent,
    });
    expect(isEditableKeyboardTarget(nonEditableChild as unknown as EventTarget)).toBe(false);
  });

  it('strictly suppresses nav shortcuts inside open dialogs (aria-modal="true", role="dialog", <dialog open>, .open=true, and sheets)', () => {
    const ariaModalDialog = makeTarget({ tagName: 'DIV', attrs: { 'aria-modal': 'true' } });
    const roleDialog = makeTarget({ tagName: 'DIV', attrs: { role: 'dialog' } });
    const roleAlertDialog = makeTarget({ tagName: 'DIV', attrs: { role: 'alertdialog' } });
    const nativeDialogAttr = makeTarget({ tagName: 'DIALOG', attrs: { open: '' } });
    const nativeDialogProp = makeTarget({ tagName: 'DIALOG', open: true });
    const sheetOverlay = makeTarget({ tagName: 'DIV', attrs: { 'data-slot': 'sheet-content' } });

    const blockingTargets: readonly MockDomTarget[] = [
      makeTarget({ tagName: 'BUTTON', parentElement: ariaModalDialog }),
      makeTarget({ tagName: 'BUTTON', parentElement: roleDialog }),
      makeTarget({ tagName: 'BUTTON', parentElement: roleAlertDialog }),
      makeTarget({ tagName: 'BUTTON', parentElement: nativeDialogAttr }),
      makeTarget({ tagName: 'BUTTON', parentElement: nativeDialogProp }),
      makeTarget({ tagName: 'DIV', parentElement: sheetOverlay }),
    ];

    for (const target of blockingTargets) {
      for (const key of navKeysToBlock) {
        const res = resolveSignNavShortcut(
          { key, target: target as unknown as EventTarget },
          { pendingPrefix: 'g', prefixAtMs: NOW_MS },
          { nowMs: NOW_MS + 100 },
        );
        expect(res.action).toBeNull();
        expect(res.consumed).toBe(false);
      }
    }

    // Closed <dialog> and [data-closed] overlay must NOT block shortcuts.
    const closedNativeDialog = makeTarget({ tagName: 'DIALOG', open: false });
    const closedOverlay = makeTarget({
      tagName: 'DIV',
      attrs: { role: 'dialog', 'data-closed': '' },
    });
    const inClosedDialog = makeTarget({ tagName: 'DIV', parentElement: closedNativeDialog });
    const inClosedOverlay = makeTarget({ tagName: 'DIV', parentElement: closedOverlay });

    expect(
      resolveSignNavShortcut({ key: 'n', target: inClosedDialog as unknown as EventTarget }).action,
    ).toBe('new_envelope');
    expect(
      resolveSignNavShortcut({ key: '/', target: inClosedOverlay as unknown as EventTarget }).action,
    ).toBe('focus_search');
  });

  it('prevents cross-feature collisions between Prepare Studio Ctrl/Cmd+D and eSign G-chord navigation', () => {
    const bodyTarget = makeTarget({ tagName: 'BODY' }) as unknown as EventTarget;
    const ctrlD: SignNavKeyboardEventLike = { key: 'd', ctrlKey: true, target: bodyTarget };
    const metaD: SignNavKeyboardEventLike = { key: 'd', metaKey: true, target: bodyTarget };

    // Navigation shortcuts ignore Ctrl/Cmd+D and clear any pending G chord.
    const navCtrlD = resolveSignNavShortcut(
      ctrlD,
      { pendingPrefix: 'g', prefixAtMs: NOW_MS },
      { nowMs: NOW_MS + 50 },
    );
    expect(navCtrlD.action).toBeNull();
    expect(navCtrlD.consumed).toBe(false);
    expect(navCtrlD.nextChord).toEqual(INITIAL_SIGN_NAV_CHORD_STATE);

    expect(resolveSignNavShortcut(metaD).action).toBeNull();

    // Prepare Studio matches Ctrl/Cmd+D duplicate, Arrow nudges, and ignores editable inputs/buttons.
    expect(
      matchStudioFieldShortcut({
        key: 'd',
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        target: bodyTarget,
      }),
    ).toEqual({ type: 'duplicate' });
    expect(
      matchStudioFieldShortcut({
        key: 'ArrowRight',
        ctrlKey: false,
        metaKey: false,
        shiftKey: true,
        altKey: false,
        target: bodyTarget,
      }),
    ).toEqual({ type: 'nudge', direction: 'right', coarse: true });
    expect(
      matchStudioFieldShortcut({
        key: 'ArrowDown',
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        target: makeTarget({ tagName: 'BUTTON' }),
      }),
    ).toBeNull();
    expect(
      matchStudioFieldShortcut({
        key: 'Backspace',
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        target: makeTarget({ tagName: 'INPUT' }),
      }),
    ).toBeNull();

    // G-chord respects timeout window strictly.
    const gStart = resolveSignNavShortcut({ key: 'g', target: bodyTarget }, INITIAL_SIGN_NAV_CHORD_STATE, {
      nowMs: NOW_MS,
    });
    expect(gStart.nextChord.pendingPrefix).toBe('g');
    const expiredT = resolveSignNavShortcut({ key: 't', target: bodyTarget }, gStart.nextChord, {
      nowMs: NOW_MS + SIGN_NAV_CHORD_TIMEOUT_MS + 1,
    });
    expect(expiredT.action).toBeNull();
    const timelyR = resolveSignNavShortcut({ key: 'r', target: bodyTarget }, gStart.nextChord, {
      nowMs: NOW_MS + SIGN_NAV_CHORD_TIMEOUT_MS,
    });
    expect(timelyR.action).toBe('go_renewals');
  });

  it('clamps all Prepare Studio geometry transforms strictly within normalized [0, 1] page bounds', () => {
    const edgeField: StudioFieldGeometryItem = {
      localId: 'f-1',
      pageNumber: 1,
      xNorm: 0.85,
      yNorm: 0.92,
      wNorm: 0.2,
      hNorm: 0.1,
    };
    const otherField: StudioFieldGeometryItem = {
      localId: 'f-2',
      pageNumber: 1,
      xNorm: 0.3,
      yNorm: 0.2,
      wNorm: 0.15,
      hNorm: 0.08,
    };

    const nudged = nudgeFieldWithinBounds(edgeField, 'right', { coarse: true });
    expect(nudged.xNorm + nudged.wNorm).toBeLessThanOrEqual(1);
    expect(nudged.yNorm + nudged.hNorm).toBeLessThanOrEqual(1);

    const groupNudged = nudgeFieldGroupWithinBounds([edgeField, otherField], 'down', { coarse: true });
    for (const item of groupNudged) {
      expect(item.xNorm).toBeGreaterThanOrEqual(0);
      expect(item.yNorm).toBeGreaterThanOrEqual(0);
      expect(item.xNorm + item.wNorm).toBeLessThanOrEqual(1);
      expect(item.yNorm + item.hNorm).toBeLessThanOrEqual(1);
    }

    const dup = duplicateFieldWithinBounds(edgeField);
    expect(dup.xNorm).toBeGreaterThanOrEqual(0);
    expect(dup.yNorm).toBeGreaterThanOrEqual(0);
    expect(dup.xNorm + dup.wNorm).toBeLessThanOrEqual(1);
    expect(dup.yNorm + dup.hNorm).toBeLessThanOrEqual(1);

    const aligned = alignFields([edgeField, otherField], ['f-1', 'f-2'], 'left');
    expect(aligned[0]?.xNorm).toBe(aligned[1]?.xNorm);

    const matched = matchFieldWidth([edgeField, otherField], ['f-1', 'f-2'], 'f-1');
    expect(matched[0]?.wNorm).toBe(matched[1]?.wNorm);
    for (const item of matched) {
      expect(item.xNorm + item.wNorm).toBeLessThanOrEqual(1);
    }
  });
});

describe('Wave 42F QA (2): Quick-view URL hygiene & Recovery confidentiality boundaries (#12411)', () => {
  it('validates ?view= params cleanly and never leaks hr_contract or meeting_minutes metadata across URL, recovery, or value strip', () => {
    for (const view of ENVELOPE_QUICK_VIEWS) {
      expect(parseEnvelopeQuickViewParam(view)).toBe(view);
    }
    for (const invalid of [
      '',
      null,
      undefined,
      'hr_contract',
      'meeting_minutes',
      'signers',
      '__proto__',
      'constructor',
      'toString',
      'STALLED',
      '<script>alert(1)</script>',
    ]) {
      expect(parseEnvelopeQuickViewParam(invalid)).toBe('all');
    }

    const envelopes: SignEnvelopeSummary[] = [
      makeEnvelope({
        id: 'env-std',
        title: 'Hợp đồng dịch vụ',
        sourceKind: 'standalone',
        status: 'sent',
        sentAt: isoOffset(-60),
        expiresAt: isoOffset(24),
      }),
      makeEnvelope({
        id: 'env-hr',
        title: 'Hợp đồng lao động - Bảo mật nhân sự',
        sourceKind: 'hr_contract',
        status: 'in_progress',
        sentAt: isoOffset(-72),
        expiresAt: isoOffset(48),
      }),
      makeEnvelope({
        id: 'env-minutes',
        title: 'Biên bản họp HĐQT Q4',
        sourceKind: 'meeting_minutes',
        status: 'sent',
        sentAt: isoOffset(-80),
        expiresAt: isoOffset(30),
      }),
    ];

    // Quick-view filters operate on already-authorized list cleanly without mutating or crashing.
    const counts = computeEnvelopeQuickViewCounts(envelopes, { nowMs: NOW_MS });
    expect(counts.all).toBe(3);
    expect(counts.awaiting).toBe(3);
    expect(counts.stalled).toBe(3);
    expect(counts.expiring).toBe(3);
    expect(filterEnvelopesByQuickView(envelopes, 'stalled', { nowMs: NOW_MS }).map((e) => e.id)).toEqual([
      'env-std',
      'env-hr',
      'env-minutes',
    ]);

    // Recovery strictly blocks confidential hr_contract and meeting_minutes envelopes (and external_archived / viewer).
    for (const blockedKind of ['hr_contract', 'meeting_minutes', 'external_archived']) {
      for (const status of ['declined', 'expired', 'voided']) {
        expect(
          isEnvelopeRecoverable({
            status,
            sourceKind: blockedKind,
            role: 'owner',
            hasSourceDocument: true,
          }),
        ).toBe(false);
      }
    }

    expect(
      isEnvelopeRecoverable({
        status: 'declined',
        sourceKind: 'standalone',
        role: 'viewer',
        hasSourceDocument: true,
      }),
    ).toBe(false);

    // SSR of SignEnvelopeRecoveryBanner returns empty HTML for hr_contract & meeting_minutes (zero metadata leakage).
    const confidentialSigners: readonly EnvelopeRecoverySignerLike[] = [
      {
        id: 's-hr',
        name: 'Nhân sự Mật',
        signerRole: 'signer',
        status: 'declined',
        declineReason: 'Lương 95.000.000 VND cần điều chỉnh',
      },
    ];
    for (const kind of ['hr_contract', 'meeting_minutes']) {
      const html = renderLocale(
        h(SignEnvelopeRecoveryBanner, {
          orgSlug: 'acme',
          envelopeId: `env-${kind}`,
          envelopeTitle: 'Tài liệu bảo mật tuyệt đối',
          status: 'declined',
          sourceKind: kind,
          role: 'owner',
          hasSourceDocument: true,
          signers: confidentialSigners,
          onRecoverDraft: vi.fn(),
        }),
        'vi',
      );
      expect(html).toBe('');
      expect(html).not.toContain('Tài liệu bảo mật tuyệt đối');
      expect(html).not.toContain('95.000.000');
    }

    // Valid standalone declined envelope builds autoSend:false draft input and strips repeated recovery suffixes.
    const draft = buildRecoveryDraftInput({
      envelopeId: 'env-std',
      title: 'Hợp đồng dịch vụ (Bản nháp mới) (Copy)',
      locale: 'vi',
    });
    expect(draft.autoSend).toBe(false);
    expect(draft.title).toBe('Hợp đồng dịch vụ (Bản nháp mới)');
    expect(draft.title.length).toBeLessThanOrEqual(RECOVERY_DRAFT_TITLE_MAX_LENGTH);

    const longDraft = buildRecoveryDraftInput({
      envelopeId: 'env-long',
      title: 'A'.repeat(400),
      locale: 'en',
    });
    expect(longDraft.autoSend).toBe(false);
    expect(longDraft.title.length).toBeLessThanOrEqual(RECOVERY_DRAFT_TITLE_MAX_LENGTH);
    expect(longDraft.title.endsWith(' (New draft)')).toBe(true);

    const ctx = buildRecoveryContext({
      status: 'declined',
      envelopeTitle: 'Hợp đồng dịch vụ',
      documentCount: 2,
      fieldCount: 5,
      signers: confidentialSigners,
    });
    expect(ctx?.stoppedReasonKind).toBe('declined');
    expect(ctx?.declinedByName).toBe('Nhân sự Mật');
  });
});

describe('Wave 42F QA (3): Audit timeline redaction, empty states, and large event lists (#12411)', () => {
  it('redacts all token, JWT, API key, OTP, PIN, and public signing URL shapes without corrupting Vietnamese titles', () => {
    const fakeJwt = ['eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJ', 'zdWIiOiIxMjM0NTY3ODkwIn0', '.', 'sig0123456789-'].join('');
    const tainted = [
      'HĐ\n\tBearer secret_bearer_999',
      'token=tok_demo_abc',
      'access_token=acc_123',
      'signing_token=sig_456',
      'session_token=ses_789',
      'api_key=demo_key_000',
      'secret:my_secret_val',
      'otp:654321',
      'pin=9988',
      'passcode:123456',
      fakeJwt,
      '/-/sign/rawTok1',
      '/-/sign#fragTok2',
      '/-/sign?t=queryTok3',
      '/-/sign/d#directTok4',
      '/-/sign/d?t=directQueryTok5',
      '/-/sign/d?token=directQueryTok6&step=1',
      '/-/sign?utm_campaign=a+b#rawTokPlus',
    ].join(' ');

    const cleaned = sanitizeAuditSummaryText(tainted);
    for (const leaked of [
      'secret_bearer_999',
      'tok_demo_abc',
      'acc_123',
      'sig_456',
      'ses_789',
      'demo_key_000',
      'my_secret_val',
      '654321',
      '9988',
      '123456',
      fakeJwt,
      'sig0123456789-',
      'rawTok1',
      'fragTok2',
      'queryTok3',
      'directTok4',
      'directQueryTok5',
      'directQueryTok6',
      'rawTokPlus',
      '\n',
      '\t',
    ]) {
      expect(cleaned).not.toContain(leaked);
    }
    expect(cleaned).not.toContain('[REDACTED]-');
    // Trailing closing delimiters after a signing URL are preserved while the token is redacted.
    expect(sanitizeAuditSummaryText('Link (/-/sign/rawTok1), ok')).toBe('Link ([REDACTED]), ok');

    // Legitimate Vietnamese business titles mentioning "pin" (battery) stay intact.
    expect(sanitizeAuditSummaryText('Hợp đồng mua pin: Lithium 48V - Công ty TNHH Đặng & Cộng Sự')).toBe(
      'Hợp đồng mua pin: Lithium 48V - Công ty TNHH Đặng & Cộng Sự',
    );
  });

  it('handles empty event lists cleanly in both VI and EN and omits panel markup when empty', () => {
    expect(computeAuditTimelineCounts([])).toEqual({
      all: 0,
      signing_otp: 0,
      comments_revisions: 0,
      payment_seal: 0,
    });
    expect(filterAuditTimeline([], 'signing_otp')).toEqual([]);

    const viEmpty = formatAuditTimelineSummary({
      envelopeTitle: 'Hợp đồng trống',
      locale: 'vi',
      events: [],
    });
    const enEmpty = formatAuditTimelineSummary({
      envelopeTitle: 'Empty contract',
      locale: 'en',
      events: [],
    });
    expect(viEmpty).toContain('Tổng số sự kiện: 0');
    expect(viEmpty).toContain('(Không có sự kiện nào trong mục này)');
    expect(enEmpty).toContain('Total events: 0');
    expect(enEmpty).toContain('(No events in this category)');

    const html = renderLocale(
      h(SignAuditTimelinePanel, {
        envelopeTitle: 'Empty contract',
        events: [],
      }),
      'vi',
    );
    expect(html).toBe('');
  });

  it('handles large out-of-order event lists (1,500 events) deterministically without leaking payloads or em dashes', () => {
    const eventTypes = ['signer_otp_verified', 'comment_added', 'deposit_notice_recorded', 'envelope_created'] as const;
    const total = 1500;
    const events: SignAuditTimelineEvent[] = [];
    for (let i = total; i >= 1; i -= 1) {
      events.push({
        id: `ev-${i}`,
        seq: i,
        eventType: eventTypes[(i - 1) % eventTypes.length]!,
        actorType: i % 2 === 0 ? 'signer' : 'member',
        actorLabel: i === 1 ? 'Người ký token=never_leak_actor' : `Người dùng ${i}`,
        occurredAt: new Date(Date.parse('2026-12-01T00:00:00.000Z') + i * 60_000).toISOString(),
        payload: {
          otp: '987654',
          signingToken: `secret_payload_${i}`,
          pin: '4321',
        },
      });
    }

    const counts = computeAuditTimelineCounts(events);
    expect(counts).toEqual({
      all: 1500,
      signing_otp: 375,
      comments_revisions: 375,
      payment_seal: 375,
    });
    expect(AUDIT_TIMELINE_CATEGORIES).toEqual([
      'all',
      'signing_otp',
      'comments_revisions',
      'payment_seal',
    ]);

    const summary = formatAuditTimelineSummary({
      envelopeTitle: 'Hợp đồng tổng hợp /-/sign/d?t=never_leak_title',
      locale: 'vi',
      events,
      category: 'all',
      envelopeStatus: 'completed',
      sealedSha256: 'a1b2c3d4e5f60718293a4b5c6d7e8f9011223344556677889900aabbccddeeff',
    });

    expect(summary).toContain('Tổng số sự kiện: 1500');
    expect(summary).not.toContain('never_leak_title');
    expect(summary).not.toContain('never_leak_actor');
    expect(summary).not.toContain('secret_payload_1');
    expect(summary).not.toContain('987654');
    expect(summary).not.toContain('\u2014');
    expect(summary.indexOf('#1 |')).toBeGreaterThan(-1);
    expect(summary.indexOf('#1500 |')).toBeGreaterThan(summary.indexOf('#1 |'));
    // Source order was not mutated.
    expect(events[0]?.seq).toBe(1500);
  });
});

describe('Wave 42F QA (4): Template variable preview XSS safety & Vietnamese diacritics (#12411)', () => {
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.teardownScopedDom();
      harness = null;
    }
  });

  it('rejects HTML/script tags inside {{...}} placeholders, avoids recursive expansion, and handles Vietnamese diacritics', () => {
    const templateWithXssTag =
      'Hợp đồng của {{customer_name}} - {{<script>alert(1)</script>}} - {{<img src=x onerror=alert(1)>}} - MST {{mst}}';

    const vars = extractTemplateVariables(templateWithXssTag);
    expect(vars.map((v) => v.name)).toEqual(['customer_name', 'mst']);

    const malformed = detectMalformedTemplateTags(templateWithXssTag);
    expect(malformed).toHaveLength(2);
    expect(malformed.every((m) => m.kind === 'invalid_name')).toBe(true);

    // Single-pass substitution never recursively expands placeholders injected via user input.
    const rendered = renderTemplatePreviewText('Bên B: {{customer_name}} | MST: {{mst}}', {
      customer_name: '<script>alert("xss")</script> {{mst}}',
      mst: '0101234567-001',
    });
    expect(rendered.replacedCount).toBe(2);
    expect(rendered.unresolvedVariables).toEqual([]);
    expect(rendered.renderedText).toBe('Bên B: <script>alert("xss")</script> {{mst}} | MST: 0101234567-001');

    // Inherited Object.prototype keys never leak functions into rendered output.
    const protoRendered = renderTemplatePreviewText('Ký: {{constructor}} {{__proto__}}', {});
    expect(protoRendered.renderedText).toBe('Ký: {{constructor}} {{__proto__}}');
    expect(protoRendered.unresolvedVariables).toEqual(['constructor', '__proto__']);

    // Full Vietnamese diacritics + Vietnam MST/CCCD/phone/date/amount validation.
    const vnVars = extractTemplateVariables(
      'Bên B: {{customer_name}}, Địa chỉ: {{address}}, MST: {{mst}}, CCCD: {{cccd}}, SĐT: {{phone}}, Email: {{email}}, Ngày: {{effective_date}}, Giá trị: {{contract_value}}',
    );
    const vnValues: Record<string, string> = {
      customer_name: 'Nguyễn Thị Ánh Tuyết - Công ty Cổ phần Đặng & Cộng Sự',
      address: 'Số 123 Nguyễn Huệ, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
      mst: '0101234567-001',
      cccd: '079095001234',
      phone: '+84 901 234 567',
      email: 'anh.tuyet@example.com',
      effective_date: '24/12/2026',
      contract_value: '120.000.000 đồng (Một trăm hai mươi triệu đồng)',
    };
    const validation = validateTemplateVariableValues(vnVars, vnValues);
    expect(validation.valid).toBe(true);
    expect(validation.filledCount).toBe(vnVars.length);
    expect(validation.issues).toEqual([]);

    const vnPreview = renderTemplatePreviewText(
      'Hợp đồng ký với {{customer_name}} tại {{address}} trị giá {{contract_value}}',
      vnValues,
    );
    expect(vnPreview.renderedText).toContain('Nguyễn Thị Ánh Tuyết - Công ty Cổ phần Đặng & Cộng Sự');
    expect(vnPreview.renderedText).toContain('Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh');
    expect(vnPreview.renderedText).toContain('120.000.000 đồng (Một trăm hai mươi triệu đồng)');

    const sampleVi = buildSampleVariableValues(vnVars, 'vi');
    expect(validateTemplateVariableValues(vnVars, sampleVi).valid).toBe(true);
    const sampleEn = buildSampleVariableValues(vnVars, 'en');
    expect(validateTemplateVariableValues(vnVars, sampleEn).valid).toBe(true);
  });

  it('escapes HTML/script payloads safely in SSR and live interactive DOM of SignTemplateVariablePreviewCard', async () => {
    const xssPayload = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
    const ssrHtml = renderLocale(
      h(SignTemplateVariablePreviewCard, {
        templateId: 'tpl-xss-1',
        templateTitle: `Hợp đồng {{customer_name}} ${xssPayload}`,
        defaultExpanded: true,
      }),
      'vi',
    );
    expect(ssrHtml).not.toContain('<script>');
    expect(ssrHtml).not.toContain('<img src=x');
    expect(ssrHtml).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');

    // Mount live DOM and type XSS payload into variable input.
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        h(IntlProvider, {
          locale: 'vi',
          messages: catalog('vi'),
          timeZone: 'Asia/Ho_Chi_Minh',
          children: h(SignTemplateVariablePreviewCard, {
            templateId: 'tpl-xss-dom',
            templateTitle: 'Hợp đồng {{customer_name}}',
            defaultExpanded: true,
          }),
        }),
      );
    });

    const input = container.querySelector('[data-testid="sign-tpl-var-input-customer_name"]');
    expect(input).not.toBeNull();
    const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
    await act(async () => {
      input!.type = 'text';
      valueSetter.call(input!, xssPayload);
      input!.dispatchEvent({
        type: 'input',
        target: input!,
        currentTarget: input!,
        bubbles: true,
        cancelable: true,
      });
    });

    const renderedPre = container.querySelector('[data-testid="sign-tpl-var-preview-rendered-text"]');
    expect(renderedPre).not.toBeNull();
    expect(renderedPre!.textContent).toContain(xssPayload);
    expect(renderedPre!.querySelector('script')).toBeNull();
    expect(renderedPre!.querySelector('img')).toBeNull();
  });
});

describe('Wave 42F QA (5): Monthly value rollup decimal.js edge cases, Preflight & Receipt (#12411)', () => {
  it('handles zero, negative, invalid, multi-currency, and >Number.MAX_SAFE_INTEGER VND amounts accurately via decimal.js', () => {
    // 0 / negative / invalid amounts yield empty rollup and strip hides gracefully.
    const zeroRollup = computeSignMonthlyValueRollup({
      now: '2026-12-15T10:00:00.000Z',
      envelopes: [
        { envelopeId: 'z1', status: 'completed', completedAt: '2026-12-05T00:00:00.000Z', contractValue: '0', currency: 'VND' },
        { envelopeId: 'z2', status: 'completed', completedAt: '2026-12-05T00:00:00.000Z', contractValue: '0.00', currency: 'USD' },
        { envelopeId: 'z3', status: 'sent', contractValue: '-500000', currency: 'VND' },
        { envelopeId: 'z4', status: 'sent', contractValue: 'NaN', currency: 'VND' },
        { envelopeId: 'z5', status: 'sent', contractValue: '1e9', currency: 'VND' },
      ],
      deposits: [{ envelopeId: 'z6', amount: '0', currency: 'VND' }],
    });
    expect(zeroRollup.hasAnyValue).toBe(false);
    expect(zeroRollup.signedThisMonth).toEqual([]);
    expect(zeroRollup.awaitingSignature).toEqual([]);
    expect(zeroRollup.pendingDeposit).toEqual([]);
    expect(
      renderLocale(
        h(SignMonthlyValueStrip, {
          monthlyValue: zeroRollup,
          renewals: [],
          deposits: [],
        }),
        'vi',
      ),
    ).toBe('');

    // Multi-currency + exact decimal.js arithmetic + huge VND amounts > Number.MAX_SAFE_INTEGER (9007199254740991).
    const multiRollup = computeSignMonthlyValueRollup({
      now: '2026-12-15T10:00:00.000Z',
      timeZone: DEFAULT_ROLLUP_TIME_ZONE,
      envelopes: [
        { envelopeId: 'v1', status: 'completed', completedAt: '2026-12-05T00:00:00.000Z', contractValue: '9007199254740992', currency: 'VND' },
        { envelopeId: 'v2', status: 'completed', completedAt: '2026-12-06T00:00:00.000Z', contractValue: '1', currency: 'VND' },
        { envelopeId: 'u1', status: 'completed', completedAt: '2026-12-07T00:00:00.000Z', contractValue: '0.1', currency: 'USD' },
        { envelopeId: 'u2', status: 'completed', completedAt: '2026-12-08T00:00:00.000Z', contractValue: '0.2', currency: 'USD' },
        { envelopeId: 'e1', status: 'completed', completedAt: '2026-12-09T00:00:00.000Z', contractValue: '1250.50', currency: 'EUR' },
        { envelopeId: 's1', status: 'completed', completedAt: '2026-12-10T00:00:00.000Z', contractValue: '400', currency: 'SGD' },
        { envelopeId: 'j1', status: 'completed', completedAt: '2026-12-11T00:00:00.000Z', contractValue: '50000', currency: 'JPY' },
        // Confidential hr_contract and meeting_minutes excluded by default.
        { envelopeId: 'hr1', status: 'completed', sourceKind: 'hr_contract', completedAt: '2026-12-12T00:00:00.000Z', contractValue: '999999999', currency: 'VND' },
        { envelopeId: 'mm1', status: 'sent', sourceKind: 'meeting_minutes', contractValue: '888888888', currency: 'VND' },
      ],
      deposits: [
        { envelopeId: 'd1', amount: '1250000000000', currency: 'VND' },
        { envelopeId: 'd2', amount: '875000000000', currency: 'VND' },
      ],
    });

    expect(multiRollup.hasAnyValue).toBe(true);
    expect(multiRollup.excludedHrContractCount).toBe(1);
    expect(multiRollup.excludedMeetingMinutesCount).toBe(1);
    expect(multiRollup.signedThisMonth).toEqual([
      { currency: 'VND', total: '9007199254740993', count: 2 },
      { currency: 'USD', total: '0.3', count: 2 },
      { currency: 'EUR', total: '1250.5', count: 1 },
      { currency: 'JPY', total: '50000', count: 1 },
      { currency: 'SGD', total: '400', count: 1 },
    ]);
    expect(multiRollup.pendingDeposit).toEqual([
      { currency: 'VND', total: '2125000000000', count: 2 },
    ]);

    // formatMoney formats exact large decimal strings without precision loss.
    expect(formatMoney('9007199254740993', 'vi', 'VND')).toContain('9.007.199.254.740.993');
    expect(formatMoney('2125000000000', 'en', 'VND')).toContain('2,125,000,000,000');
    expect(normalizeSignRollupCurrency('usd')).toBe('USD');
    expect(normalizeSignRollupCurrency('invalid')).toBe('VND');

    // Home adapter excludes confidential deposits even when envelopeId collides with Object.prototype keys ("__proto__").
    const homeRollup = computeSignHomeMonthlyValueRollup({
      now: '2026-12-15T10:00:00.000Z',
      renewals: [
        makeRenewal({
          id: 'env-1',
          status: 'completed',
          completedAt: '2026-12-10T00:00:00.000Z',
          contractValue: '500000000',
          currency: 'VND',
        }),
      ],
      deposits: [makeDeposit({ envelopeId: '__proto__', amount: '25000000', currency: 'VND' })],
      envelopes: [
        { id: 'env-1', sourceKind: 'standalone' },
        { id: '__proto__', sourceKind: 'hr_contract' },
      ],
    });
    expect(homeRollup.pendingDeposit).toEqual([]);
    expect(homeRollup.excludedHrContractCount).toBe(1);
  });

  it('verifies Send Preflight decimal formatting & jump planning plus Post-Sign Receipt stage clarity', () => {
    expect(formatPreflightVndAmount('9007199254740993.50')).toBe('9.007.199.254.740.993,5');
    expect(formatPreflightVndAmount('0')).toBe('0');
    expect(formatPreflightVndAmount('')).toBeNull();

    const preflight = buildSendPreflightChecks({
      signers: [
        { id: 's1', name: 'Nguyễn Văn A', email: '', signerRole: 'signer', deliveryMode: 'email' },
      ],
      fields: [],
      expiresAt: '2026-12-01T00:00:00.000Z',
      nowMs: NOW_MS,
    });
    expect(preflight.canSend).toBe(false);
    expect(preflight.blockerCount).toBe(3);
    expect(planSendPreflightJump({ focusSection: 'fields' }, true)).toEqual({
      shouldCloseStudio: false,
      shouldFocusMainPage: false,
    });
    expect(planSendPreflightJump({ focusSection: 'signers' }, true)).toEqual({
      shouldCloseStudio: true,
      shouldFocusMainPage: true,
    });

    const receipt = buildPostSignReceiptModel({
      title: 'Hợp đồng cung cấp dịch vụ 2026',
      orgName: 'Công ty TNHH Minh Anh',
      status: 'in_progress',
      signerRole: 'signer',
      signerName: 'Trần Thị Bình',
      signedAt: '2026-12-23T08:30:00.000Z',
      signers: [
        { name: 'Trần Thị Bình', status: 'signed', signedAt: '2026-12-23T08:30:00.000Z' },
        { name: 'Lê Văn Cường', status: 'pending' },
      ],
    });
    expect(receipt.completionStage).toBe('waiting_other_parties');
    expect(receipt.isMultiParty).toBe(true);
    expect(receipt.remainingParties).toBe(1);
    expect(formatPostSignReceiptTimestamp(receipt.timestampIso, 'vi')).toContain('23/12/2026');
    expect(formatPostSignReceiptTimestamp(receipt.timestampIso, 'en')).toContain('23/12/2026');
  });
});

describe('Wave 42F QA (6): Bilingual VI/EN i18n parity & 375px mobile 44px touch-target/a11y checks (#12411)', () => {
  it('enforces 100% VI/EN leaf key parity, identical ICU placeholders, and zero em dashes across all Wave 40-41 namespaces', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');

    const wave40_41Subtrees = [
      'sign.quickViews',
      'sign.monthlyValue',
      'sign.ceremony.receipt',
      'sign.sendConfirm.preflight',
      'sign.evidence.timelineCategories',
      'sign.templates.variablePreview',
      'sign.recoveryBanner',
      'sign.navShortcuts',
    ] as const;

    let totalVerifiedKeys = 0;
    for (const subtreePath of wave40_41Subtrees) {
      const viLeaves = flattenLeaves(readNestedRecord(viCatalog, subtreePath));
      const enLeaves = flattenLeaves(readNestedRecord(enCatalog, subtreePath));
      const viKeys = Object.keys(viLeaves).sort();
      const enKeys = Object.keys(enLeaves).sort();

      expect(viKeys, `Key parity mismatch in ${subtreePath}`).toEqual(enKeys);
      expect(viKeys.length, `Expected non-empty subtree ${subtreePath}`).toBeGreaterThan(0);

      for (const key of viKeys) {
        const viVal = viLeaves[key]!;
        const enVal = enLeaves[key]!;
        expect(viVal.trim().length, `Empty VI value at ${subtreePath}.${key}`).toBeGreaterThan(0);
        expect(enVal.trim().length, `Empty EN value at ${subtreePath}.${key}`).toBeGreaterThan(0);
        expect(
          extractIcuPlaceholders(viVal),
          `ICU placeholder mismatch at ${subtreePath}.${key}`,
        ).toEqual(extractIcuPlaceholders(enVal));
        expect(viVal, `Em dash found in VI ${subtreePath}.${key}`).not.toContain('\u2014');
        expect(enVal, `Em dash found in EN ${subtreePath}.${key}`).not.toContain('\u2014');
        totalVerifiedKeys += 1;
      }
    }

    const auditSummaryEvidenceKeys = [
      'copyTimelineSummary',
      'timelineSummaryCopied',
      'timelineSummaryCopyFailed',
      'timelineFilterLabel',
      'timelineCategoryEmpty',
      'timelineResetFilter',
    ] as const;
    const viEvidence = readNestedRecord(viCatalog, 'sign.evidence');
    const enEvidence = readNestedRecord(enCatalog, 'sign.evidence');
    for (const key of auditSummaryEvidenceKeys) {
      const viVal = viEvidence[key];
      const enVal = enEvidence[key];
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect((viVal as string).trim().length).toBeGreaterThan(0);
      expect((enVal as string).trim().length).toBeGreaterThan(0);
      expect(extractIcuPlaceholders(viVal as string)).toEqual(extractIcuPlaceholders(enVal as string));
      expect(viVal as string).not.toContain('\u2014');
      expect(enVal as string).not.toContain('\u2014');
      totalVerifiedKeys += 1;
    }

    expect(totalVerifiedKeys).toBeGreaterThanOrEqual(160);
  });

  it('verifies >=44px (min-h-11 / h-11) interactive touch targets, ARIA landmarks, and 375px wrap safety across all Wave 40-41 components in VI and EN', () => {
    const sampleEvents: readonly SignAuditTimelineEvent[] = [
      {
        id: 'ev-1',
        seq: 1,
        eventType: 'signer_otp_verified',
        actorType: 'signer',
        actorLabel: 'Nguyễn Văn An',
        occurredAt: '2026-12-23T08:00:00.000Z',
      },
      {
        id: 'ev-2',
        seq: 2,
        eventType: 'envelope_sealed',
        actorType: 'system',
        actorLabel: null,
        occurredAt: '2026-12-23T09:00:00.000Z',
      },
    ];

    const preflightReport = buildSendPreflightChecks({
      signers: [{ id: 's1', name: 'Nguyễn Văn A', email: '', signerRole: 'signer', deliveryMode: 'email' }],
      fields: [],
      expiresAt: null,
      nowMs: NOW_MS,
    });

    const monthlyRollup = computeSignMonthlyValueRollup({
      now: '2026-12-15T10:00:00.000Z',
      envelopes: [
        {
          envelopeId: 'm1',
          status: 'completed',
          completedAt: '2026-12-10T00:00:00.000Z',
          contractValue: '150000000',
          currency: 'VND',
        },
      ],
    });

    const components: readonly { name: string; element: ReactElement; minButtons: number; requiredMarkers: readonly string[] }[] = [
      {
        name: 'SignMonthlyValueStrip',
        element: h(SignMonthlyValueStrip, { monthlyValue: monthlyRollup, renewals: [], deposits: [] }),
        minButtons: 0,
        requiredMarkers: ['<section', 'aria-label=', 'grid-cols-1'],
      },
      {
        name: 'SignPostSignReceiptCard',
        element: h(SignPostSignReceiptCard, {
          receipt: {
            title: 'Hợp đồng dịch vụ siêu dài không ngắt dòng_2026_v1_final_confirmed',
            orgName: 'Công ty TNHH Minh Anh',
            status: 'completed',
            hasSealedPdf: true,
            signerName: 'Nguyễn Văn An',
            signedAt: '2026-12-23T08:00:00.000Z',
          },
        }),
        minButtons: 1,
        requiredMarkers: ['aria-labelledby=', 'role="status"', '[overflow-wrap:anywhere]'],
      },
      {
        name: 'SignSendPreflightChecklist',
        element: h(SignSendPreflightChecklist, { report: preflightReport, onJumpToFix: vi.fn() }),
        minButtons: 2,
        requiredMarkers: ['aria-labelledby=', 'role="status"', 'aria-live="polite"', '[overflow-wrap:anywhere]'],
      },
      {
        name: 'SignAuditTimelinePanel',
        element: h(SignAuditTimelinePanel, {
          envelopeTitle: 'Hợp đồng dịch vụ',
          envelopeStatus: 'completed',
          events: sampleEvents,
        }),
        minButtons: 5,
        requiredMarkers: ['role="group"', 'aria-pressed=', 'role="status"', 'aria-live="polite"'],
      },
      {
        name: 'SignTemplateVariablePreviewCard',
        element: h(SignTemplateVariablePreviewCard, {
          templateId: 'tpl-a11y',
          templateTitle: 'Hợp đồng {{customer_name}} - MST {{mst}}',
          defaultExpanded: true,
        }),
        minButtons: 3,
        requiredMarkers: ['aria-expanded="true"', 'aria-controls=', 'aria-describedby=', 'break-words'],
      },
      {
        name: 'SignEnvelopeRecoveryBanner',
        element: h(SignEnvelopeRecoveryBanner, {
          orgSlug: 'acme',
          envelopeId: 'env-rec',
          envelopeTitle: 'Hợp đồng bị từ chối',
          status: 'declined',
          sourceKind: 'standalone',
          role: 'owner',
          hasSourceDocument: true,
          signers: [{ id: 's1', name: 'Trần Thu Hà', signerRole: 'signer', status: 'declined', declineReason: 'Cần sửa giá' }],
          onRecoverDraft: vi.fn(),
          onCustomizeRecipients: vi.fn(),
        }),
        minButtons: 2,
        requiredMarkers: ['role="status"', 'aria-live="polite"', 'flex-col'],
      },
      {
        name: 'SignShortcutsDialog',
        element: h(SignShortcutsDialog, { open: true, onOpenChange: vi.fn(), canWriteSign: true }),
        minButtons: 2,
        requiredMarkers: ['aria-modal="true"', 'aria-label=', '<kbd'],
      },
      {
        name: 'SignShortcutsLegend',
        element: h(
          SignShortcutsLegend as (props: { canWriteSign?: boolean | undefined }) => ReactElement,
          { canWriteSign: true },
        ),
        minButtons: 0,
        requiredMarkers: ['<kbd', 'sign-shortcuts-safety-note'],
      },
    ];

    for (const locale of ['vi', 'en'] as const) {
      for (const entry of components) {
        const html = renderLocale(entry.element, locale);
        expect(html.length, `${entry.name} (${locale}) should render non-empty markup`).toBeGreaterThan(0);

        for (const marker of entry.requiredMarkers) {
          expect(html, `${entry.name} (${locale}) missing marker ${marker}`).toContain(marker);
        }

        const buttonTags = extractButtonOpeningTags(html);
        expect(
          buttonTags.length,
          `${entry.name} (${locale}) expected at least ${entry.minButtons} buttons`,
        ).toBeGreaterThanOrEqual(entry.minButtons);

        for (const tag of buttonTags) {
          const has44pxTarget = /\b(?:min-h-11|h-11)\b/.test(tag);
          expect(
            has44pxTarget,
            `${entry.name} (${locale}) button lacks 44px touch target (min-h-11/h-11): ${tag}`,
          ).toBe(true);
        }
      }
    }
  });
});

describe('Wave 42F QA (7): 100% AI-off deterministic parity across all Wave 40-41 modules (#12411)', () => {
  it('contains zero LLM, AI availability, or network fetch dependencies across all Wave 40-41 helpers and components', () => {
    const wave40_41SourceFiles = [
      'features/sign/envelope-quick-views.ts',
      'features/sign/studio-field-geometry.ts',
      'features/sign/post-sign-receipt.ts',
      'features/sign/send-preflight.ts',
      'features/sign/audit-timeline-filter.ts',
      'features/sign/template-variable-preview.ts',
      'features/sign/envelope-recovery.ts',
      'features/sign/sign-nav-shortcuts.ts',
      'lib/sign-monthly-value-rollup.ts',
      'components/sign/SignMonthlyValueStrip.tsx',
      'components/sign/SignPostSignReceiptCard.tsx',
      'components/sign/SignSendPreflightChecklist.tsx',
      'components/sign/SignAuditTimelinePanel.tsx',
      'components/sign/SignTemplateVariablePreviewCard.tsx',
      'components/sign/SignEnvelopeRecoveryBanner.tsx',
      'components/sign/SignShortcutsDialog.tsx',
    ] as const;

    const forbiddenPatterns: readonly RegExp[] = [
      /\buseAiAvailability\b/,
      /\bai\.meter\b/,
      /\bfetch\s*\(/,
      /\bapiFetch\b/,
      /packages\/agent/,
      /openai/i,
    ];

    for (const relPath of wave40_41SourceFiles) {
      const fullPath = path.join(APP_SRC_DIR, relPath);
      const source = fs.readFileSync(fullPath, 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(source), `Unexpected AI/network dependency (${pattern}) in ${relPath}`).toBe(
          false,
        );
      }
    }
  });

  it('produces identical deterministic outputs across repeated pure helper executions with zero network access', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network call forbidden in AI-off deterministic Wave 40-41 helpers');
    });

    try {
      const env = makeEnvelope({ id: 'det-1', status: 'sent', sentAt: isoOffset(-50), expiresAt: isoOffset(12) });
      expect(computeEnvelopeQuickViewCounts([env], { nowMs: NOW_MS })).toEqual(
        computeEnvelopeQuickViewCounts([env], { nowMs: NOW_MS }),
      );

      const preflightInput = {
        signers: [{ id: 's1', name: 'An', email: 'an@example.com', signerRole: 'signer', deliveryMode: 'email' }],
        fields: [{ signerId: 's1', fieldType: 'signature' }],
        expiresAt: isoOffset(48),
        nowMs: NOW_MS,
      };
      expect(buildSendPreflightChecks(preflightInput)).toEqual(buildSendPreflightChecks(preflightInput));

      const auditInput = {
        envelopeTitle: 'HĐ 01',
        locale: 'vi' as const,
        events: [
          {
            id: 'e1',
            seq: 1,
            eventType: 'signer_signed',
            actorType: 'signer',
            actorLabel: 'An',
            occurredAt: '2026-12-23T08:00:00.000Z',
          },
        ],
      };
      expect(formatAuditTimelineSummary(auditInput)).toBe(formatAuditTimelineSummary(auditInput));

      const tplText = 'Kính gửi {{customer_name}}, MST {{mst}}';
      const tplVals = { customer_name: 'Nguyễn Văn An', mst: '0101234567' };
      expect(renderTemplatePreviewText(tplText, tplVals)).toEqual(renderTemplatePreviewText(tplText, tplVals));

      const rollupInput = {
        now: '2026-12-15T00:00:00.000Z',
        envelopes: [
          {
            envelopeId: 'e1',
            status: 'completed',
            completedAt: '2026-12-10T00:00:00.000Z',
            contractValue: '10000000',
            currency: 'VND',
          },
        ],
      };
      expect(computeSignMonthlyValueRollup(rollupInput)).toEqual(computeSignMonthlyValueRollup(rollupInput));

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
