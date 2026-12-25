// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated cross-feature regression, org/session scope-fencing & PII-stripping safety,
// CSV-formula & HTML XSS safety, bilingual VI/EN i18n parity (<=140-char copy ratchet),
// 375px mobile >=44px touch-target/wrapping/a11y, and 100% AI-off QA suite
// for eSign Wave 47 (Wave 48E, Slice 163, #12783).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SignSessionMismatchError,
  type SignFieldRecord,
  type SignSignerRecord,
} from '../src/lib/sign-api.ts';
import type { SignCloneFieldLike } from '../src/lib/sign-clone-remap.ts';

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const pass =
    (tag: string) =>
    ({
      children,
      closeLabel: _closeLabel,
      showCloseButton: _showCloseButton,
      finalFocus: _finalFocus,
      ...rest
    }: Record<string, unknown> & { children?: ReactNode }) =>
      createElement(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { role: 'dialog', 'aria-modal': 'true' }, children) : null,
    DialogClose: pass('button'),
    DialogContent: pass('div'),
    DialogHeader: pass('div'),
    DialogFooter: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const proxyNode = (segments: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? segments : [...segments, options.input],
            queryFn: () => Promise.reject(new Error('not fetched in SSR QA test')),
          });
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: () => Promise.resolve({}) });
        }
        if (prop === 'key') return () => segments;
        return proxyNode([...segments, prop]);
      },
    });
  return {
    orpc: proxyNode([]),
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const {
  SigningOrderPreview,
  buildSigningOrderFlow,
  computeActiveSignerSwapOrders,
} = await import('../src/components/sign/signing-order-preview.tsx');
import type { SigningOrderPreviewSigner } from '../src/components/sign/signing-order-preview.tsx';

const {
  CloneForCounterpartyModal,
  buildFreshCounterpartyDefaultTitle,
  buildFreshCounterpartyRoleLabel,
  executeCloneForCounterparty,
  isCloneForCounterpartyEligible,
  selectDefaultCounterpartySignerId,
  validateCloneCounterpartyForm,
} = await import('../src/components/sign/clone-for-counterparty-modal.tsx');

const {
  AuditTimelineExport,
  AUDIT_TIMELINE_ACTOR_FILTERS,
  auditTimelineCsvFilename,
  auditTimelinePrintFilename,
  buildAuditTimelineCsv,
  buildAuditTimelinePrintHtml,
  classifyAuditEventActor,
  computeAuditActorCounts,
  extractAuditEventMetadata,
  filterAuditEventsByActor,
} = await import('../src/components/sign/audit-timeline-export.tsx');
import type { SignAuditExportEvent } from '../src/components/sign/audit-timeline-export.tsx';

const { PostSignReceiptCard } = await import('../src/components/sign/post-sign-receipt-card.tsx');
const {
  buildPostSignReceiptModel,
  formatPostSignReceiptTimestamp,
  sanitizeReceiptText,
  sanitizeVerificationSha256,
} = await import('../src/features/sign/post-sign-receipt.ts');

const APP_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');

function renderLocaleStrict(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const intlErrors: string[] = [];
  const html = renderToStaticMarkup(
    h(
      QueryClientProvider,
      { client: qc },
      h(IntlProvider, {
        locale,
        messages: catalog(locale),
        timeZone: 'Asia/Ho_Chi_Minh',
        onError: (err) => {
          intlErrors.push(err.message);
        },
        children: element,
      }),
    ),
  );
  expect(intlErrors, `Unexpected use-intl errors in locale=${locale}`).toEqual([]);
  return html;
}

function extractButtonOpeningTags(html: string): string[] {
  return html.match(/<button\b[^>]*>/g) ?? [];
}

function assertPairedLabels(html: string, componentName: string): void {
  const labelForIds = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1] ?? ''));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (/type="hidden"/.test(tag)) continue;
    const idMatch = /\bid="([^"]+)"/.exec(tag);
    const ariaLabelMatch = /\baria-label="([^"]+)"/.exec(tag);
    expect(
      Boolean((idMatch && labelForIds.has(idMatch[1] ?? '')) || ariaLabelMatch),
      `${componentName}: unlabelled form control ${tag}`,
    ).toBe(true);
  }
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
  const matches = [...message.matchAll(/\{\s*([a-zA-Z0-9_]+)\s*(?=[},])/g)].map((m) => m[1] ?? '');
  return [...new Set(matches)].sort();
}

function makeSampleSigners(): readonly SignSignerRecord[] {
  return [
    {
      id: 'sig-a',
      routingOrder: 1,
      signerRole: 'signer',
      roleLabel: 'Bên A (MST 0100109107)',
      name: 'Nguyễn Văn An',
      email: 'party-a@example.com',
      phone: '0901111111',
      deliveryMode: 'email',
      requireEmailOtp: false,
      status: 'signed',
    } as SignSignerRecord,
    {
      id: 'sig-b',
      routingOrder: 2,
      signerRole: 'signer',
      roleLabel: 'Bên B (MST 0312345678)',
      name: 'Trần Thị Cũ',
      email: 'old-counterparty@example.com',
      phone: '0909999998',
      deliveryMode: 'email',
      requireEmailOtp: false,
      status: 'signed',
    } as SignSignerRecord,
  ];
}

function makeSampleFields(): readonly SignFieldRecord[] {
  return [
    {
      id: 'f-1',
      documentId: 'doc-1',
      signerId: 'sig-a',
      fieldType: 'signature',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.7,
      wNorm: 0.25,
      hNorm: 0.08,
      required: true,
    } as SignFieldRecord,
    {
      id: 'f-2',
      documentId: 'doc-1',
      signerId: 'sig-b',
      fieldType: 'signature',
      pageNumber: 1,
      xNorm: 0.6,
      yNorm: 0.7,
      wNorm: 0.25,
      hNorm: 0.08,
      required: true,
    } as SignFieldRecord,
  ];
}

function makeSampleAuditEvents(): readonly SignAuditExportEvent[] {
  return [
    {
      id: 'ev-1',
      seq: 1,
      eventType: 'envelope_sent',
      actorType: 'user',
      actorLabel: 'Nguyễn Minh An',
      occurredAt: '2026-12-24T02:00:00.000Z',
      payload: { channel: 'email', token: 'secret-token-never-export' },
      documentSha256: 'a'.repeat(64),
      eventHash: '1'.repeat(64),
    },
    {
      id: 'ev-2',
      seq: 2,
      eventType: 'signer_signed',
      actorType: 'signer',
      actorLabel: 'Trần Thị Bình',
      occurredAt: '2026-12-24T03:15:00.000Z',
      payload: { otpChannel: 'email', otpCode: '999888', pin: '1234' },
      documentSha256: 'a'.repeat(64),
      eventHash: '2'.repeat(64),
    },
    {
      id: 'ev-3',
      seq: 3,
      eventType: 'envelope_sealed',
      actorType: 'user',
      actorLabel: 'Hệ thống CA',
      occurredAt: '2026-12-24T03:16:00.000Z',
      payload: { caProvider: 'VNPT-CA' },
      documentSha256: 'b'.repeat(64),
      eventHash: '3'.repeat(64),
    },
  ];
}

describe('Wave 48E QA (1): Visual Signing Order Flow Preview (47A, #12730) deterministic routing & CC-skipping swap (#12783)', () => {
  it('builds deterministic sequential/parallel flows, groups shared steps, and swaps across intervening CC recipients', () => {
    const signers: readonly SigningOrderPreviewSigner[] = [
      { id: 's-3', name: 'Giám đốc Trần', routingOrder: 3, signerRole: 'approver', roleLabel: 'Giám đốc', deliveryMode: 'email' },
      { id: 'cc-1', name: 'Kế toán CC', routingOrder: 2, signerRole: 'cc', deliveryMode: 'email' },
      { id: 's-1', name: 'Nhân viên An', routingOrder: 1, signerRole: 'signer', roleLabel: 'Bên A', deliveryMode: 'email' },
      { id: 's-2', name: 'Đối tác Bình', routingOrder: 1, signerRole: 'signer', roleLabel: 'Bên B', deliveryMode: 'link' },
    ];

    const seqFlow = buildSigningOrderFlow(signers, 'sequential');
    expect(seqFlow.activeSignerCount).toBe(3);
    expect(seqFlow.totalRecipientCount).toBe(4);
    expect(seqFlow.hasDuplicateOrders).toBe(true);
    expect(seqFlow.ccRecipients.map((r) => r.id)).toEqual(['cc-1']);
    expect(seqFlow.steps.map((step) => ({
      stepNumber: step.stepNumber,
      routingOrder: step.routingOrder,
      isParallelGroup: step.isParallelGroup,
      ids: step.signers.map((s) => s.id),
    }))).toEqual([
      { stepNumber: 1, routingOrder: 1, isParallelGroup: true, ids: ['s-1', 's-2'] },
      { stepNumber: 2, routingOrder: 3, isParallelGroup: false, ids: ['s-3'] },
    ]);

    const parFlow = buildSigningOrderFlow(signers, 'parallel');
    expect(parFlow.hasDuplicateOrders).toBe(false);
    expect(parFlow.steps).toHaveLength(1);
    expect(parFlow.steps[0]?.isParallelGroup).toBe(true);
    expect(parFlow.steps[0]?.signers.map((s) => s.id)).toEqual(['s-3', 's-1', 's-2']);

    // Empty / CC-only edge cases.
    expect(buildSigningOrderFlow([], 'sequential').steps).toEqual([]);
    expect(
      buildSigningOrderFlow(
        [{ id: 'cc-only', name: 'Audit CC', routingOrder: 1, signerRole: 'cc' }],
        'parallel',
      ).steps,
    ).toEqual([]);

    // Active signer swap skips intervening CC and rejects CC or out-of-bounds moves.
    const midCcList: readonly SigningOrderPreviewSigner[] = [
      { id: 'a', name: 'Signer A', routingOrder: 1, signerRole: 'signer' },
      { id: 'cc', name: 'Middle CC', routingOrder: 2, signerRole: 'cc' },
      { id: 'b', name: 'Signer B', routingOrder: 3, signerRole: 'approver' },
    ];
    expect(computeActiveSignerSwapOrders(midCcList, 'a', 1)).toEqual([
      { signerId: 'b', routingOrder: 1 },
      { signerId: 'cc', routingOrder: 2 },
      { signerId: 'a', routingOrder: 3 },
    ]);
    expect(computeActiveSignerSwapOrders(midCcList, 'a', -1)).toBeNull();
    expect(computeActiveSignerSwapOrders(midCcList, 'b', 1)).toBeNull();
    expect(computeActiveSignerSwapOrders(midCcList, 'cc', 1)).toBeNull();
  });
});

describe('Wave 48E QA (2): 1-Click Clone Envelope for New Counterparty (47B, #12731) PII stripping & org/session fencing (#12783)', () => {
  it('enforces eligibility, strips previous counterparty MST, validates inputs, and blocks cross-org/cross-session writes', async () => {
    expect(isCloneForCounterpartyEligible({ status: 'completed', canDuplicate: true })).toBe(true);
    expect(isCloneForCounterpartyEligible({ status: 'sent', canDuplicate: true })).toBe(true);
    expect(isCloneForCounterpartyEligible({ status: 'in_progress', canDuplicate: true })).toBe(true);
    expect(isCloneForCounterpartyEligible({ status: 'draft', canDuplicate: true })).toBe(false);
    expect(isCloneForCounterpartyEligible({ status: 'completed', canDuplicate: false })).toBe(false);

    const sourceSigners = makeSampleSigners();
    expect(selectDefaultCounterpartySignerId(sourceSigners)).toBe('sig-b');

    const viTitle = buildFreshCounterpartyDefaultTitle('Hợp đồng dịch vụ', 'Công ty Mới', 'vi');
    expect(viTitle).toBe('Hợp đồng dịch vụ - Công ty Mới');
    expect(viTitle).not.toContain('\u2014');
    expect(viTitle).not.toContain('\u2013');
    expect(buildFreshCounterpartyDefaultTitle('Service Agreement', '', 'en')).toBe(
      'Service Agreement (new counterparty)',
    );

    // Strips both structured and hand-typed MST variants from previous counterparty roleLabel.
    expect(buildFreshCounterpartyRoleLabel('Bên B (MST 0312345678)', '')).toBe('Bên B');
    expect(buildFreshCounterpartyRoleLabel('Bên B - MST: 0312345678', '0100109107')).toBe(
      'Bên B (MST 0100109107)',
    );

    // Form validation: email required in email mode, optional in link mode, phone length & MST checks.
    const invalidForm = validateCloneCounterpartyForm(
      { title: '', name: '', email: 'not-an-email', phone: '123', mst: 'abc', deliveryMode: 'email' },
      { requireCounterparty: true },
    );
    expect(invalidForm.valid).toBe(false);
    expect(invalidForm.titleError).toBe('title_required');
    expect(invalidForm.nameError).toBe('name_required');
    expect(invalidForm.emailError).toBe('email_invalid');
    expect(invalidForm.phoneError).toBe('phone_invalid');
    expect(invalidForm.mstError).toBe('invalid_characters');

    const validLinkForm = validateCloneCounterpartyForm(
      { title: 'HĐ Mới', name: 'Công ty Mới', email: '', phone: '', mst: '', deliveryMode: 'link' },
      { requireCounterparty: true },
    );
    expect(validLinkForm.valid).toBe(true);

    // Happy path: old counterparty PII (name, email, phone, MST) never leaks to addSigner.
    const addedPayloads: Array<Record<string, unknown>> = [];
    const clonedFields: readonly SignCloneFieldLike[] = [
      { documentId: 'doc-1', signerId: 'cloned-a', fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.2, hNorm: 0.08, required: true, proposedByAi: false },
      { documentId: 'doc-1', signerId: 'cloned-b', fieldType: 'signature', pageNumber: 1, xNorm: 0.6, yNorm: 0.7, wNorm: 0.2, hNorm: 0.08, required: true, proposedByAi: false },
    ];
    const clonedSigners: readonly SignSignerRecord[] = [
      { ...sourceSigners[0]!, id: 'cloned-a' },
      { ...sourceSigners[1]!, id: 'cloned-b' },
    ];

    const happy = await executeCloneForCounterparty({
      sourceEnvelopeId: 'env-src',
      newTitle: 'Hợp đồng dịch vụ - Công ty Mới',
      sourceSigners,
      targetSignerId: 'sig-b',
      canSwap: true,
      counterparty: {
        name: 'Công ty Mới',
        email: 'new-party@example.com',
        phone: '0902222222',
        mst: '0100109107',
        deliveryMode: 'email',
      },
      pinnedOrgSlug: 'org-a',
      requestGen: 1,
      getActiveOrg: () => 'org-a',
      getOpenGen: () => 1,
      isMounted: () => true,
      readSessionId: async () => 'sess-1',
      duplicateEnvelope: async () => ({ envelopeId: 'env-cloned' }),
      getEnvelope: async () => ({ signers: clonedSigners, fields: clonedFields }),
      addSigner: async (payload) => {
        addedPayloads.push(payload as unknown as Record<string, unknown>);
        return { signerId: 'cloned-new-b' };
      },
      setFields: async () => ({}),
      removeSigner: async () => ({}),
    });

    expect(happy).toEqual({
      cancelled: false,
      envelopeId: 'env-cloned',
      swapped: true,
      partialWarning: false,
    });
    expect(addedPayloads).toHaveLength(1);
    const serializedAdd = JSON.stringify(addedPayloads[0]);
    expect(serializedAdd).toContain('new-party@example.com');
    expect(serializedAdd).not.toContain('old-counterparty@example.com');
    expect(serializedAdd).not.toContain('Trần Thị Cũ');
    expect(serializedAdd).not.toContain('0909999998');
    expect(serializedAdd).not.toContain('0312345678');

    // Org switch mid-flight cancels before any subsequent write.
    let activeOrg = 'org-a';
    const addSignerSpy = vi.fn(async () => ({ signerId: 'never' }));
    const orgSwitched = await executeCloneForCounterparty({
      sourceEnvelopeId: 'env-src',
      newTitle: 'HĐ Org Switch',
      sourceSigners,
      targetSignerId: 'sig-b',
      canSwap: true,
      counterparty: {
        name: 'Công ty Mới',
        email: 'new-party@example.com',
        phone: '',
        mst: '',
        deliveryMode: 'email',
      },
      pinnedOrgSlug: 'org-a',
      requestGen: 1,
      getActiveOrg: () => activeOrg,
      getOpenGen: () => 1,
      isMounted: () => true,
      readSessionId: async () => 'sess-1',
      duplicateEnvelope: async () => {
        activeOrg = 'org-b';
        return { envelopeId: 'env-cloned-2' };
      },
      getEnvelope: async () => ({ signers: clonedSigners, fields: clonedFields }),
      addSigner: addSignerSpy,
      setFields: async () => ({}),
      removeSigner: async () => ({}),
    });
    expect(orgSwitched).toEqual({ cancelled: true });
    expect(addSignerSpy).not.toHaveBeenCalled();

    // Session rotation mid-flight throws SignSessionMismatchError before write.
    let currentSession = 'sess-1';
    const sessionAddSpy = vi.fn(async () => ({ signerId: 'never' }));
    await expect(
      executeCloneForCounterparty({
        sourceEnvelopeId: 'env-src',
        newTitle: 'HĐ Session Rotate',
        sourceSigners,
        targetSignerId: 'sig-b',
        canSwap: true,
        counterparty: {
          name: 'Công ty Mới',
          email: 'new-party@example.com',
          phone: '',
          mst: '',
          deliveryMode: 'email',
        },
        pinnedOrgSlug: 'org-a',
        requestGen: 1,
        getActiveOrg: () => 'org-a',
        getOpenGen: () => 1,
        isMounted: () => true,
        readSessionId: async () => currentSession,
        duplicateEnvelope: async () => {
          currentSession = 'sess-rotated';
          return { envelopeId: 'env-cloned-3' };
        },
        getEnvelope: async () => ({ signers: clonedSigners, fields: clonedFields }),
        addSigner: sessionAddSpy,
        setFields: async () => ({}),
        removeSigner: async () => ({}),
      }),
    ).rejects.toBeInstanceOf(SignSessionMismatchError);
    expect(sessionAddSpy).not.toHaveBeenCalled();
  });
});

describe('Wave 48E QA (3): Audit Timeline Actor Filter & Printable/CSV Export (47C, #12732) formula & XSS safety (#12783)', () => {
  it('classifies actors, strips secrets from metadata, neutralizes CSV formulas, and escapes printable HTML', () => {
    expect(AUDIT_TIMELINE_ACTOR_FILTERS).toEqual(['all', 'sender', 'signer', 'system_ca']);

    const events = makeSampleAuditEvents();
    expect(classifyAuditEventActor(events[0]!)).toBe('sender');
    expect(classifyAuditEventActor(events[1]!)).toBe('signer');
    expect(classifyAuditEventActor(events[2]!)).toBe('system_ca');

    expect(computeAuditActorCounts(events)).toEqual({
      all: 3,
      sender: 1,
      signer: 1,
      system_ca: 1,
    });
    expect(filterAuditEventsByActor(events, 'signer').map((e) => e.id)).toEqual(['ev-2']);

    // Metadata extraction never leaks OTP codes, PINs, or tokens.
    const meta = extractAuditEventMetadata(events[1]!, 'vi');
    expect(meta.channel).toBe('email');
    expect(JSON.stringify(meta)).not.toContain('999888');
    expect(JSON.stringify(meta)).not.toContain('1234');

    // CSV formula-injection neutralization across =, +, -, @, tab-prefixed, and space-prefixed payloads.
    const dangerousEvents: readonly SignAuditExportEvent[] = [
      {
        id: 'ev-f1',
        seq: 1,
        eventType: '=HYPERLINK("http://evil.test","Click")',
        actorType: 'user',
        actorLabel: '+cmd|"/C calc"!A0',
        occurredAt: '2026-12-24T02:00:00.000Z',
        payload: { channel: '@SUM(1+1)', token: 'secret-token-never-export' },
        eventHash: 'a'.repeat(64),
      },
      {
        id: 'ev-f2',
        seq: 2,
        eventType: '-2+3+cmd',
        actorType: 'signer',
        actorLabel: '\t=1+1',
        occurredAt: '2026-12-24T03:00:00.000Z',
        payload: { channel: '  =2+2' },
        eventHash: 'b'.repeat(64),
      },
    ];

    const csv = buildAuditTimelineCsv({
      events: dangerousEvents,
      locale: 'vi',
      actorFilter: 'all',
      sourceSha256: 'c'.repeat(64),
      sealedSha256: 'd'.repeat(64),
    });
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).toContain(`"'=HYPERLINK`);
    expect(csv).toContain(`"'+cmd`);
    expect(csv).toContain(`,'@SUM(1+1),`);
    expect(csv).toContain(`,'-2+3+cmd,`);
    expect(csv).toContain(`,'=1+1,`);
    expect(csv).toContain(`,'=2+2,`);
    expect(csv).not.toContain('secret-token-never-export');

    expect(auditTimelineCsvFilename('Hợp đồng Lao động 2026', 'signer', '2026-12-25')).toBe(
      'ludy-audit-timeline-hop-dong-lao-dong-2026-signer-2026-12-25.csv',
    );
    expect(auditTimelinePrintFilename('Hợp đồng Lao động 2026', 'system_ca', '2026-12-25')).toBe(
      'ludy-audit-timeline-hop-dong-lao-dong-2026-system_ca-2026-12-25.html',
    );

    // Printable HTML strictly escapes XSS payloads and omits em/en dashes.
    const printHtml = buildAuditTimelinePrintHtml({
      envelopeTitle: 'Hợp đồng <script>alert(1)</script>',
      envelopeStatus: 'completed',
      certificateCode: 'SIGN-2026-<img src=x onerror=alert(1)>',
      sourceSha256: 'a'.repeat(64),
      sealedSha256: 'b'.repeat(64),
      events: [
        {
          ...events[0]!,
          actorLabel: 'Sender <script>evil()</script>',
          payload: { channel: '<b>email</b>', token: 'secret-token-never-export' },
        },
      ],
      actorFilter: 'all',
      locale: 'vi',
      generatedAtLabel: '25/12/2026 11:00',
    });
    expect(printHtml).toContain('@page { size: A4 portrait; margin: 12mm; }');
    expect(printHtml).not.toContain('<script>');
    expect(printHtml).not.toContain('<img src=x');
    expect(printHtml).not.toContain('secret-token-never-export');
    expect(printHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(printHtml).not.toContain('\u2014');
    expect(printHtml).not.toContain('\u2013');
  });
});

describe('Wave 48E QA (4): External Signer Post-Sign Receipt Card (47D, #12733) stages & SHA-256 hygiene (#12783)', () => {
  it('distinguishes sealed, sealing, and waiting stages, validates SHA-256 strictly, and formats ICT timestamps', () => {
    expect(sanitizeReceiptText('  Hợp đồng thuê nhà  ')).toBe('Hợp đồng thuê nhà');
    expect(sanitizeReceiptText('   ')).toBeNull();

    const validSha = 'A'.repeat(64);
    expect(sanitizeVerificationSha256(validSha)).toBe('a'.repeat(64));
    expect(sanitizeVerificationSha256('not-a-sha256-token')).toBeNull();
    expect(sanitizeVerificationSha256('<script>alert(1)</script>')).toBeNull();

    const viTs = formatPostSignReceiptTimestamp('2026-12-25T04:30:00.000Z', 'vi');
    const enTs = formatPostSignReceiptTimestamp('2026-12-25T04:30:00.000Z', 'en');
    expect(viTs).toContain('2026');
    expect(enTs).toContain('2026');
    expect(formatPostSignReceiptTimestamp('invalid-date', 'vi')).toBeNull();

    const sealedModel = buildPostSignReceiptModel({
      title: 'Hợp đồng dịch vụ',
      orgName: 'Công ty TNHH Bình An',
      status: 'completed',
      signerName: 'Nguyễn Minh An',
      signerRole: 'signer',
      roleLabel: 'Bên B',
      signedAt: '2026-12-25T04:30:00.000Z',
      hasSealedPdf: true,
      sealedSha256: validSha,
      sealedSha256Source: 'downloaded',
    });
    expect(sealedModel.completionStage).toBe('sealed');
    expect(sealedModel.timestampKind).toBe('signer_signed_at');
    expect(sealedModel.verificationSha256).toBe('a'.repeat(64));
    expect(sealedModel.verificationSha256Source).toBe('downloaded');

    const sealingModel = buildPostSignReceiptModel({
      title: 'Hợp đồng dịch vụ',
      status: 'completed',
      completedAt: '2026-12-25T04:35:00.000Z',
      hasSealedPdf: false,
      hasCertificate: false,
    });
    expect(sealingModel.completionStage).toBe('all_signed_sealing');
    expect(sealingModel.timestampKind).toBe('envelope_completed_at');

    const waitingModel = buildPostSignReceiptModel({
      title: 'Hợp đồng hai bên',
      status: 'in_progress',
      signerRole: 'approver',
      hasCountersigner: true,
      countersignerRoleLabel: 'Giám đốc Bên A',
      signers: [
        { name: 'Bên B', status: 'signed' },
        { name: 'Bên A', status: 'pending' },
      ],
    });
    expect(waitingModel.completionStage).toBe('waiting_other_parties');
    expect(waitingModel.isMultiParty).toBe(true);
    expect(waitingModel.signedParties).toBe(1);
    expect(waitingModel.totalParties).toBe(2);
    expect(waitingModel.remainingParties).toBe(1);
    expect(waitingModel.countersignerRoleLabel).toBe('Giám đốc Bên A');
  });
});

describe('Wave 48E QA (5): Bilingual VI/EN i18n parity, <=140-char copy ratchet & zero dashes across Wave 47A-47D (#12783)', () => {
  it('enforces 100% VI/EN leaf key parity, identical ICU placeholders, <=140-char length, and zero em/en dashes', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');

    const wave47Subtrees = [
      'sign.signingOrderPreview',
      'sign.cloneCounterparty',
      'sign.evidence.actorFilters',
      'sign.ceremony.receipt',
    ] as const;

    const wave47EvidenceKeys = [
      'actorFilterLabel',
      'actorFilterEmpty',
      'actorResetFilter',
      'exportCsvButton',
      'exportPrintButton',
      'exportCsvDone',
      'exportPrintOpened',
      'exportPrintDownloaded',
    ] as const;

    const assertLeafPair = (label: string, viVal: string, enVal: string): void => {
      expect(viVal.trim().length, `Empty VI value at ${label}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `Empty EN value at ${label}`).toBeGreaterThan(0);
      expect(viVal.length, `VI copy ratchet (>140 chars) exceeded at ${label}: ${viVal}`).toBeLessThanOrEqual(140);
      expect(enVal.length, `EN copy ratchet (>140 chars) exceeded at ${label}: ${enVal}`).toBeLessThanOrEqual(140);
      expect(extractIcuPlaceholders(viVal), `ICU placeholder mismatch at ${label}`).toEqual(
        extractIcuPlaceholders(enVal),
      );
      expect(viVal, `Em/en dash found in VI ${label}`).not.toMatch(/[\u2013\u2014]/);
      expect(enVal, `Em/en dash found in EN ${label}`).not.toMatch(/[\u2013\u2014]/);
    };

    let totalVerifiedKeys = 0;
    for (const subtreePath of wave47Subtrees) {
      const viLeaves = flattenLeaves(readNestedRecord(viCatalog, subtreePath));
      const enLeaves = flattenLeaves(readNestedRecord(enCatalog, subtreePath));
      const viKeys = Object.keys(viLeaves).sort();
      const enKeys = Object.keys(enLeaves).sort();

      expect(viKeys, `Key parity mismatch in ${subtreePath}`).toEqual(enKeys);
      expect(viKeys.length, `Expected non-empty subtree ${subtreePath}`).toBeGreaterThan(0);

      for (const key of viKeys) {
        assertLeafPair(`${subtreePath}.${key}`, viLeaves[key]!, enLeaves[key]!);
        totalVerifiedKeys += 1;
      }
    }

    const viEvidence = readNestedRecord(viCatalog, 'sign.evidence');
    const enEvidence = readNestedRecord(enCatalog, 'sign.evidence');
    for (const key of wave47EvidenceKeys) {
      const viVal = viEvidence[key];
      const enVal = enEvidence[key];
      expect(typeof viVal, `Missing VI sign.evidence.${key}`).toBe('string');
      expect(typeof enVal, `Missing EN sign.evidence.${key}`).toBe('string');
      assertLeafPair(`sign.evidence.${key}`, viVal as string, enVal as string);
      totalVerifiedKeys += 1;
    }

    expect(totalVerifiedKeys).toBeGreaterThanOrEqual(110);
  });
});

describe('Wave 48E QA (6): 375px Mobile >=44px touch-target, wrapping, paired labels & XSS checks in VI and EN (#12783)', () => {
  it('verifies >=44px (min-h-11) buttons, [overflow-wrap:anywhere], paired labels, zero Intl errors, and zero XSS across Wave 47A-47D', () => {
    const xssTitle = 'SuperLongUnbrokenContractTitle2026 <script>alert(1)</script>';
    const xssCompany = 'SuperLongUnbrokenCompanyName2026 <script>alert(1)</script>';
    const sampleSigners = makeSampleSigners();
    const sampleFields = makeSampleFields();
    const sampleEvents = makeSampleAuditEvents();

    const surfaces: readonly {
      name: string;
      element: ReactElement;
      minButtons: number;
      checkLabels: boolean;
      requiredMarkers: readonly string[];
    }[] = [
      {
        name: 'SigningOrderPreview (sequential editable + CC)',
        element: h(SigningOrderPreview, {
          signers: [
            { id: 's-1', name: `Nguyễn Minh An ${xssTitle}`, routingOrder: 1, signerRole: 'signer', roleLabel: 'Bên A', deliveryMode: 'email' },
            { id: 's-2', name: 'Trần Thị Bình', routingOrder: 2, signerRole: 'approver', roleLabel: 'Giám đốc', deliveryMode: 'link' },
            { id: 'cc-1', name: xssCompany, routingOrder: 3, signerRole: 'cc' },
          ],
          routingMode: 'sequential',
          canEdit: true,
          onChangeRoutingMode: vi.fn(),
          onMoveSigner: vi.fn(),
        }),
        minButtons: 6,
        checkLabels: false,
        requiredMarkers: [
          'signing-order-preview',
          'signing-order-preview-mode-toggle',
          'signing-order-preview-steps',
          'signing-order-preview-cc-footer',
          '[overflow-wrap:anywhere]',
          'min-h-11',
        ],
      },
      {
        name: 'SigningOrderPreview (parallel compact)',
        element: h(SigningOrderPreview, {
          signers: [
            { id: 's-1', name: 'Nguyễn Minh An', routingOrder: 1, signerRole: 'signer', deliveryMode: 'email' },
            { id: 's-2', name: 'Trần Thị Bình', routingOrder: 2, signerRole: 'signer', deliveryMode: 'link' },
          ],
          routingMode: 'parallel',
          compact: true,
        }),
        minButtons: 0,
        checkLabels: false,
        requiredMarkers: [
          'signing-order-preview',
          'signing-order-preview-parallel-list',
          'signing-order-preview-summary',
        ],
      },
      {
        name: 'CloneForCounterpartyModal (eligible swap form)',
        element: h(CloneForCounterpartyModal, {
          open: true,
          onOpenChange: vi.fn(),
          orgSlug: 'acme',
          envelopeId: 'env-47b',
          envelopeTitle: xssTitle,
          envelopeStatus: 'completed',
          canDuplicate: true,
          documentCount: 2,
          signers: sampleSigners,
          fields: sampleFields,
          onCompleted: vi.fn(),
        }),
        minButtons: 2,
        checkLabels: true,
        requiredMarkers: [
          'sign-clone-for-counterparty-modal',
          'sign-clone-cp-cleared-notice',
          'sign-clone-cp-title-input',
          'sign-clone-cp-slot-select',
          'sign-clone-cp-name-input',
          'sign-clone-cp-email-input',
          'sign-clone-cp-mst-input',
          'sign-clone-cp-delivery-select',
          'sign-clone-cp-phone-input',
          '[overflow-wrap:anywhere]',
          'min-h-11',
        ],
      },
      {
        name: 'AuditTimelineExport (actor pills + CSV/print + timeline panel)',
        element: h(AuditTimelineExport, {
          envelopeTitle: xssTitle,
          envelopeStatus: 'completed',
          certificateCode: 'SIGN-2026-047',
          sourceSha256: 'a'.repeat(64),
          sealedSha256: 'b'.repeat(64),
          events: [
            { ...sampleEvents[0]!, eventType: xssTitle },
            sampleEvents[1]!,
            sampleEvents[2]!,
          ],
        }),
        minButtons: 11,
        checkLabels: false,
        requiredMarkers: [
          'sign-audit-timeline-export',
          'sign-audit-actor-pills',
          'sign-audit-export-csv-btn',
          'sign-audit-export-print-btn',
          'sign-audit-timeline-panel',
          '[overflow-wrap:anywhere]',
          'min-h-11',
        ],
      },
      {
        name: 'PostSignReceiptCard (sealed + SHA-256 + download + print)',
        element: h(PostSignReceiptCard, {
          receipt: {
            title: xssTitle,
            orgName: xssCompany,
            status: 'completed',
            signerName: `Nguyễn Minh An ${xssTitle}`,
            signerRole: 'signer',
            roleLabel: 'Bên B',
            signedAt: '2026-12-25T04:30:00.000Z',
            hasSealedPdf: true,
            sealedSha256: 'f'.repeat(64),
            sealedSha256Source: 'server',
          },
          onDownloadSealed: vi.fn(),
          downloadError: `Download failed for ${xssTitle}`,
        }),
        minButtons: 3,
        checkLabels: false,
        requiredMarkers: [
          'post-sign-receipt-card',
          'post-sign-receipt-stage-badge',
          'post-sign-receipt-next-step',
          'post-sign-receipt-hash-section',
          'post-sign-receipt-copy-hash-btn',
          'post-sign-receipt-download-btn',
          'post-sign-receipt-print-btn',
          'post-sign-receipt-download-error',
          '[overflow-wrap:anywhere]',
          'break-all',
          'min-h-11',
        ],
      },
      {
        name: 'PostSignReceiptCard (waiting other parties)',
        element: h(PostSignReceiptCard, {
          receipt: {
            title: xssTitle,
            status: 'in_progress',
            signerName: 'Trần Thị Bình',
            signerRole: 'approver',
            hasCountersigner: true,
            countersignerRoleLabel: 'Giám đốc Bên A',
            signers: [
              { name: 'Trần Thị Bình', status: 'signed' },
              { name: 'Giám đốc Bên A', status: 'pending' },
            ],
          },
        }),
        minButtons: 1,
        checkLabels: false,
        requiredMarkers: [
          'post-sign-receipt-card',
          'post-sign-receipt-stage-badge',
          'post-sign-receipt-next-step',
          'post-sign-receipt-print-btn',
          '[overflow-wrap:anywhere]',
          'min-h-11',
        ],
      },
    ];

    for (const locale of ['vi', 'en'] as const) {
      for (const surface of surfaces) {
        const html = renderLocaleStrict(surface.element, locale);
        expect(html.length, `${surface.name} (${locale}) should render non-empty markup`).toBeGreaterThan(0);
        expect(html, `${surface.name} (${locale}) leaked unescaped <script>`).not.toContain(
          '<script>alert(1)</script>',
        );

        for (const marker of surface.requiredMarkers) {
          expect(html, `${surface.name} (${locale}) missing marker ${marker}`).toContain(marker);
        }

        if (surface.checkLabels) {
          assertPairedLabels(html, `${surface.name} (${locale})`);
        }

        const buttonTags = extractButtonOpeningTags(html);
        expect(
          buttonTags.length,
          `${surface.name} (${locale}) expected at least ${surface.minButtons} buttons`,
        ).toBeGreaterThanOrEqual(surface.minButtons);

        for (const tag of buttonTags) {
          if (tag.includes('role="checkbox"')) {
            continue;
          }
          const has44pxTarget = /(?:^|[\s"])(?:min-h-11|h-11|max-md:min-h-11)(?=[\s"]|$)/.test(tag);
          expect(
            has44pxTarget,
            `${surface.name} (${locale}) button lacks 44px mobile touch target (min-h-11/h-11): ${tag}`,
          ).toBe(true);
        }
      }
    }

    // Targeted element-level wrapping regression checks for Wave 48E surgical 375px fixes.
    const cloneHtml = renderLocaleStrict(
      h(CloneForCounterpartyModal, {
        open: true,
        onOpenChange: vi.fn(),
        orgSlug: 'acme',
        envelopeId: 'env-47b-wrap',
        envelopeTitle: xssTitle,
        envelopeStatus: 'completed',
        canDuplicate: true,
        documentCount: 1,
        signers: sampleSigners,
        fields: sampleFields,
        onCompleted: vi.fn(),
      }),
      'vi',
    );
    const cloneModalTag =
      cloneHtml.match(/<div[^>]*data-testid="sign-clone-for-counterparty-modal"[^>]*>/)?.[0] ?? '';
    expect(cloneModalTag).toContain('min-w-0');
    const cloneNoticeMatch =
      cloneHtml.match(/data-testid="sign-clone-cp-cleared-notice"[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(cloneNoticeMatch).toContain('[overflow-wrap:anywhere]');
    // Old counterparty PII must never be prefilled in modal HTML on open.
    expect(cloneHtml).not.toContain('old-counterparty@example.com');
    expect(cloneHtml).not.toContain('Trần Thị Cũ');
    expect(cloneHtml).not.toContain('0909999998');
    expect(cloneHtml).not.toContain('0312345678');

    const auditHtml = renderLocaleStrict(
      h(AuditTimelineExport, {
        envelopeTitle: xssTitle,
        events: sampleEvents,
      }),
      'vi',
    );
    const auditRootTag =
      auditHtml.match(/<div[^>]*data-testid="sign-audit-timeline-export"[^>]*>/)?.[0] ?? '';
    expect(auditRootTag).toContain('min-w-0');
    const auditStatusTag =
      auditHtml.match(/<div[^>]*data-testid="sign-audit-export-status"[^>]*>/)?.[0] ?? '';
    expect(auditStatusTag).toContain('[overflow-wrap:anywhere]');
  });
});

describe('Wave 48E QA (7): 100% AI-off deterministic parity across Wave 47 modules (#12783)', () => {
  it('contains zero LLM, AI availability, or network fetch dependencies across all Wave 47A-47D modules', () => {
    const pureWave47SourceFiles = [
      'components/sign/signing-order-preview.tsx',
      'components/sign/clone-for-counterparty-modal.tsx',
      'components/sign/audit-timeline-export.tsx',
      'features/sign/audit-timeline-export.ts',
      'components/sign/post-sign-receipt-card.tsx',
      'features/sign/post-sign-receipt.ts',
    ] as const;

    const forbiddenPatterns: readonly RegExp[] = [
      /\buseAiAvailability\b/,
      /\bai\.meter\b/,
      /\bfetch\s*\(/,
      /\bapiFetch\b/,
      /packages\/agent/,
      /openai/i,
    ];

    for (const relPath of pureWave47SourceFiles) {
      const fullPath = path.join(APP_SRC_DIR, relPath);
      const source = fs.readFileSync(fullPath, 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(source), `Unexpected AI/network dependency (${pattern}) in ${relPath}`).toBe(
          false,
        );
      }
    }
  });

  it('produces identical deterministic outputs across all Wave 47A-47D helpers with zero network calls', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network call forbidden in AI-off deterministic Wave 47 helpers');
    });

    try {
      const signers: readonly SigningOrderPreviewSigner[] = [
        { id: 's-1', name: 'An', routingOrder: 1, signerRole: 'signer' },
        { id: 's-2', name: 'Bình', routingOrder: 2, signerRole: 'approver' },
      ];
      expect(buildSigningOrderFlow(signers, 'sequential')).toEqual(
        buildSigningOrderFlow(signers, 'sequential'),
      );

      expect(buildFreshCounterpartyRoleLabel('Bên B (MST 0312345678)', '0100109107')).toBe(
        buildFreshCounterpartyRoleLabel('Bên B (MST 0312345678)', '0100109107'),
      );
      expect(
        validateCloneCounterpartyForm(
          { title: 'HĐ', name: 'Mới', email: 'new@example.com', phone: '', mst: '', deliveryMode: 'email' },
          { requireCounterparty: true },
        ),
      ).toEqual(
        validateCloneCounterpartyForm(
          { title: 'HĐ', name: 'Mới', email: 'new@example.com', phone: '', mst: '', deliveryMode: 'email' },
          { requireCounterparty: true },
        ),
      );

      const events = makeSampleAuditEvents();
      expect(buildAuditTimelineCsv({ events, locale: 'vi' })).toBe(
        buildAuditTimelineCsv({ events, locale: 'vi' }),
      );
      expect(
        buildAuditTimelinePrintHtml({
          envelopeTitle: 'HĐ Kiểm toán',
          events,
          locale: 'vi',
          generatedAtLabel: '25/12/2026 11:00',
        }),
      ).toBe(
        buildAuditTimelinePrintHtml({
          envelopeTitle: 'HĐ Kiểm toán',
          events,
          locale: 'vi',
          generatedAtLabel: '25/12/2026 11:00',
        }),
      );

      const receiptInput = {
        title: 'HĐ Biên nhận',
        status: 'completed',
        signedAt: '2026-12-25T04:30:00.000Z',
        hasSealedPdf: true,
        sealedSha256: 'a'.repeat(64),
      };
      expect(buildPostSignReceiptModel(receiptInput)).toEqual(
        buildPostSignReceiptModel(receiptInput),
      );

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
