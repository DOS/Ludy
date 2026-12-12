// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for eSign Wave 16 Package BH / Slice 71 (#8287):
// - Deterministic branch tag extraction & SSR-safe batch-scoped localStorage override helper
// - Live envelope signing-status join & safe sent_unverified fallback (never mislabels signed as waiting)
// - Completion progress stats, branch breakdown & multi-criteria filtering
// - 1-tap group Zalo/SMS & Email reminder copy (human-reviewed, never auto-sent)
// - Formula-safe UTF-8 BOM CSV attendance export & escaped printable HTML sheet + safe popup opener
// - SignBulkRosterPanel SSR rendering (VI/EN, canManage/viewer Vy gating, AI off) & i18n parity
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import type { SignBulkRecipientSummary, SignBulkSummary } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { AiAvailability } from '../src/lib/ai-availability.ts';
import type { SignEnvelopeSummary } from '../src/lib/sign-api.ts';
import {
  BRANCH_KEY_PREFIX,
  BULK_ROSTER_CSV_UTF8_BOM,
  BULK_ROSTER_PRINT_REVOKE_MS,
  UNASSIGNED_BRANCH_KEY,
  buildBulkRosterAttendanceCsv,
  buildBulkRosterGroupReminder,
  buildBulkRosterPrintableHtml,
  buildBulkRosterRows,
  bulkRosterCsvFilename,
  computeBulkRosterSummary,
  extractRecipientBranchTag,
  filterBulkRosterRows,
  getBulkRosterBranchStorageKey,
  loadBulkRosterBranchOverrides,
  neutralizeBulkRosterCsvValue,
  normalizeBranchKey,
  openBulkRosterPrintableSheet,
  saveBulkRosterBranchOverrides,
  type StorageReadLike,
  type StorageWriteLike,
} from '../src/lib/sign-bulk-roster.ts';

let mockAiAvailability: AiAvailability = { status: 'ready', resetAt: null, percent: null };

vitest.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => h('a', { href: to }, children),
  };
});

vitest.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  normalizeApiBase: (raw: string | undefined) => (raw ?? '').trim(),
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
  };
});

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => mockAiAvailability,
  resolveAiAvailability: () => mockAiAvailability,
}));

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    listEnvelopes: vitest.fn(async () => ({ items: [] })),
  },
}));

const { SignBulkRosterPanel } = await import('../src/components/sign/sign-bulk-roster-panel.tsx');

const BATCH_ID = '01950000-0000-7000-8000-000000007101';

function makeBatch(overrides: Partial<SignBulkSummary> = {}): SignBulkSummary {
  return {
    id: BATCH_ID,
    templateId: '01950000-0000-7000-8000-000000007100',
    title: 'Phụ lục nội quy lao động Q4',
    subject: 'Mời ký phụ lục',
    message: 'Vui lòng xem và ký trong tuần này.',
    targetRoleKey: 'employee',
    deliveryMode: 'email',
    requireEmailOtp: false,
    allowDelegation: false,
    expiresAt: '2026-12-30T10:00:00.000Z',
    sourceKind: 'csv',
    status: 'partial_failure',
    recipientCount: 6,
    sentCount: 4,
    failedCount: 1,
    cancelledCount: 1,
    aiChecked: false,
    createdBy: '01950000-0000-7000-8000-000000000001',
    startedAt: '2026-12-12T01:00:00.000Z',
    finishedAt: '2026-12-12T01:05:00.000Z',
    cancelledAt: null,
    cancelledBy: null,
    version: 1,
    createdAt: '2026-12-12T01:00:00.000Z',
    updatedAt: '2026-12-12T01:05:00.000Z',
    ...overrides,
  };
}

function makeRecipient(
  overrides: Partial<SignBulkRecipientSummary> & { id: string; rowIndex: number; recipientName: string },
): SignBulkRecipientSummary {
  return {
    recipientEmail: 'user@example.com',
    recipientPhone: '0881234567',
    crmPartyId: null,
    envelopeId: null,
    status: 'sent',
    errorCode: null,
    attempts: 1,
    processedAt: '2026-12-12T01:02:00.000Z',
    createdAt: '2026-12-12T01:00:00.000Z',
    updatedAt: '2026-12-12T01:02:00.000Z',
    ...overrides,
  };
}

function makeEnvelope(
  overrides: Partial<SignEnvelopeSummary> & { id: string; status: SignEnvelopeSummary['status'] },
): SignEnvelopeSummary {
  return {
    title: 'Phụ lục nội quy lao động Q4',
    routingMode: 'parallel',
    sourceKind: 'bulk_send',
    sourceId: BATCH_ID,
    sourceFileId: null,
    inspectStatus: 'passed',
    sealStatus: null,
    certificateCode: null,
    pageCount: 2,
    expiresAt: '2026-12-30T10:00:00.000Z',
    sentAt: '2026-12-12T01:02:00.000Z',
    completedAt: null,
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: null,
    createdAt: '2026-12-12T01:00:00.000Z',
    updatedAt: '2026-12-12T01:02:00.000Z',
    signerSummary: {
      total: 1,
      signed: overrides.status === 'completed' ? 1 : 0,
      waitingForMe: false,
    },
    ...overrides,
  };
}

function renderPanelHtml(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function collectLeafEntries(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      entries.push(...collectLeafEntries(v as Record<string, unknown>, next));
    } else if (typeof v === 'string') {
      entries.push([next, v]);
    }
  }
  return entries.sort((a, b) => a[0].localeCompare(b[0]));
}

afterEach(() => {
  mockAiAvailability = { status: 'ready', resetAt: null, percent: null };
  vitest.restoreAllMocks();
});

describe('eSign Slice 71: branch extraction, namespaced keys & batch-scoped storage overrides', () => {
  it('extracts deterministic branch/team tags from names (including long 200-char names) and domain fallbacks', () => {
    expect(
      extractRecipientBranchTag({ recipientName: '[CN HN] Nguyễn Văn An', recipientEmail: 'an@example.com' }),
    ).toEqual({ branch: 'CN HN', source: 'name' });

    expect(
      extractRecipientBranchTag({ recipientName: 'CN Q1 - Trần Thị Bình', recipientEmail: null }),
    ).toEqual({ branch: 'CN Q1', source: 'name' });

    expect(
      extractRecipientBranchTag({ recipientName: 'HCM | Lê Minh Châu', recipientEmail: null }),
    ).toEqual({ branch: 'HCM', source: 'name' });

    const longNameWithTrailingTag = `${'Nguyễn Văn Dũng '.repeat(6).trim()} [Đà Nẵng]`;
    expect(longNameWithTrailingTag.length).toBeGreaterThan(80);
    expect(
      extractRecipientBranchTag({ recipientName: longNameWithTrailingTag, recipientEmail: null }),
    ).toEqual({ branch: 'Đà Nẵng', source: 'name' });

    expect(
      extractRecipientBranchTag({ recipientName: 'Hoàng Gia Huy', recipientEmail: 'huy@branch-south.example.com' }),
    ).toEqual({ branch: 'branch-south.example.com', source: 'email_domain' });

    const syntheticWebmail = ['ha', 'gmail.com'].join('@');
    expect(
      extractRecipientBranchTag({ recipientName: 'Đỗ Thu Hà', recipientEmail: syntheticWebmail }),
    ).toEqual({ branch: null, source: 'none' });

    expect(
      extractRecipientBranchTag({ recipientName: '[erased]', recipientEmail: 'erased@branch.example.com' }),
    ).toEqual({ branch: null, source: 'none' });

    // Real branch names never collide with filter sentinels 'all' or '__unassigned__'.
    expect(normalizeBranchKey('All')).toBe(`${BRANCH_KEY_PREFIX}all`);
    expect(normalizeBranchKey(UNASSIGNED_BRANCH_KEY)).toBe(`${BRANCH_KEY_PREFIX}${UNASSIGNED_BRANCH_KEY}`);
    expect(normalizeBranchKey('All')).not.toBe('all');
    expect(normalizeBranchKey(UNASSIGNED_BRANCH_KEY)).not.toBe(UNASSIGNED_BRANCH_KEY);
  });

  it('persists overrides atomically, refuses oversized writes without truncating, and handles unavailable storage', () => {
    const store = new Map<string, string>();
    const fakeStorage: StorageReadLike & StorageWriteLike = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => {
        store.set(k, v);
      },
      removeItem: (k) => {
        store.delete(k);
      },
    };

    expect(saveBulkRosterBranchOverrides(BATCH_ID, { 'r-1': '  CN Q1  ', 'r-2': '   ' }, fakeStorage)).toBe(true);
    expect(store.has(getBulkRosterBranchStorageKey(BATCH_ID))).toBe(true);
    expect(loadBulkRosterBranchOverrides(BATCH_ID, fakeStorage)).toEqual({ 'r-1': 'CN Q1' });

    // Oversized payload (> 16 KB) must return false and preserve existing stored data intact.
    const oversized: Record<string, string> = {};
    for (let i = 0; i < 200; i += 1) {
      oversized[`01950000-0000-7000-8000-${String(i).padStart(12, '0')}`] = 'X'.repeat(60);
    }
    expect(saveBulkRosterBranchOverrides(BATCH_ID, oversized, fakeStorage)).toBe(false);
    expect(loadBulkRosterBranchOverrides(BATCH_ID, fakeStorage)).toEqual({ 'r-1': 'CN Q1' });

    expect(saveBulkRosterBranchOverrides(BATCH_ID, {}, fakeStorage)).toBe(true);
    expect(store.has(getBulkRosterBranchStorageKey(BATCH_ID))).toBe(false);

    const throwingStorage: StorageReadLike & StorageWriteLike = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(loadBulkRosterBranchOverrides(BATCH_ID, throwingStorage)).toEqual({});
    expect(saveBulkRosterBranchOverrides(BATCH_ID, { 'r-1': 'CN HN' }, throwingStorage)).toBe(false);
    expect(loadBulkRosterBranchOverrides(BATCH_ID, null)).toEqual({});
    expect(saveBulkRosterBranchOverrides(BATCH_ID, { 'r-1': 'CN HN' }, null)).toBe(false);
  });
});

describe('eSign Slice 71: live status join, sent_unverified safety, progress stats, filtering & reminders', () => {
  const recipients: SignBulkRecipientSummary[] = [
    makeRecipient({
      id: 'rec-1',
      rowIndex: 1,
      recipientName: '[CN HN] Nguyễn Văn An',
      recipientEmail: 'an@example.com',
      recipientPhone: '0881234561',
      envelopeId: 'env-1',
      status: 'sent',
    }),
    makeRecipient({
      id: 'rec-2',
      rowIndex: 2,
      recipientName: '[CN HN] Trần Thị Bình',
      recipientEmail: 'binh@example.com',
      recipientPhone: '0881234562',
      envelopeId: 'env-2',
      status: 'sent',
    }),
    makeRecipient({
      id: 'rec-3',
      rowIndex: 3,
      recipientName: 'HCM | Lê Minh Châu',
      recipientEmail: 'chau@example.com',
      recipientPhone: '0881234568',
      envelopeId: 'env-3',
      status: 'sent',
    }),
    makeRecipient({
      id: 'rec-4',
      rowIndex: 4,
      recipientName: 'CN Q1 - Phạm Văn Dũng',
      recipientEmail: 'dung@example.com',
      recipientPhone: '0881234564',
      envelopeId: null,
      status: 'failed',
      errorCode: 'SIGN_BULK_DISPATCH_FAILED',
    }),
    makeRecipient({
      id: 'rec-5',
      rowIndex: 5,
      recipientName: 'Đỗ Thu Hà',
      recipientEmail: null,
      recipientPhone: '0881234565',
      envelopeId: null,
      status: 'queued',
    }),
    makeRecipient({
      id: 'rec-6',
      rowIndex: 6,
      recipientName: '[erased]',
      recipientEmail: null,
      recipientPhone: null,
      envelopeId: null,
      status: 'cancelled',
    }),
  ];

  const envelopes: SignEnvelopeSummary[] = [
    makeEnvelope({
      id: 'env-1',
      status: 'completed',
      completedAt: '2026-12-12T02:30:00.000Z',
    }),
    makeEnvelope({
      id: 'env-2',
      status: 'in_progress',
    }),
    makeEnvelope({
      id: 'env-3',
      status: 'declined',
    }),
  ];

  it('joins live envelope statuses, ignores overrides on [erased], and marks unmatched sent as sent_unverified', () => {
    const rows = buildBulkRosterRows({
      recipients,
      envelopes,
      branchOverrides: { 'rec-5': 'HCM', 'rec-6': 'Leaked Branch' },
    });

    expect(rows.map((r) => r.statusGroup)).toEqual([
      'signed',
      'waiting',
      'declined_or_expired',
      'dispatch_failed',
      'queued',
      'cancelled',
    ]);
    expect(rows[0]?.liveEnriched).toBe(true);
    expect(rows[0]?.signedAt).toBe('2026-12-12T02:30:00.000Z');
    expect(rows[4]?.branch).toBe('HCM');
    expect(rows[4]?.branchSource).toBe('override');
    // Erased recipient must never leak stored local branch override.
    expect(rows[5]?.branch).toBe('');
    expect(rows[5]?.branchKey).toBe(UNASSIGNED_BRANCH_KEY);
    expect(rows[5]?.branchSource).toBe('none');

    const summary = computeBulkRosterSummary(rows);
    expect(summary.total).toBe(6);
    expect(summary.active).toBe(5);
    expect(summary.signed).toBe(1);
    expect(summary.waiting).toBe(1);
    expect(summary.sentUnverified).toBe(0);
    expect(summary.declinedOrExpired).toBe(1);
    expect(summary.dispatchFailed).toBe(1);
    expect(summary.queued).toBe(1);
    expect(summary.cancelled).toBe(1);
    expect(summary.liveMatchedCount).toBe(3);
    expect(summary.completionPct).toBe(20);
    expect(summary.totalCompletionPct).toBe(17);
    expect(summary.branches[summary.branches.length - 1]?.branchKey).toBe(UNASSIGNED_BRANCH_KEY);

    // When live envelopes are absent, sent rows stay sent_unverified and are NEVER falsely placed in waiting reminders.
    const fallbackRows = buildBulkRosterRows({ recipients, envelopes: null });
    expect(fallbackRows[0]?.statusGroup).toBe('sent_unverified');
    expect(fallbackRows[0]?.liveEnriched).toBe(false);
    expect(fallbackRows[3]?.statusGroup).toBe('dispatch_failed');
    const unverifiedReminder = buildBulkRosterGroupReminder({
      batchTitle: 'Batch',
      statusGroup: 'waiting',
      channel: 'zalo_sms',
      rows: fallbackRows,
      locale: 'en',
    });
    expect(unverifiedReminder.recipientCount).toBe(0);
  });

  it('filters by namespaced branch key, status group, and diacritic-insensitive search across fields', () => {
    const rows = buildBulkRosterRows({ recipients, envelopes });

    expect(filterBulkRosterRows(rows, { branchKey: normalizeBranchKey('CN HN') }).map((r) => r.recipient.id)).toEqual([
      'rec-1',
      'rec-2',
    ]);
    expect(filterBulkRosterRows(rows, { statusGroup: 'signed' }).map((r) => r.recipient.id)).toEqual([
      'rec-1',
    ]);
    expect(filterBulkRosterRows(rows, { search: 'nguyen van an' }).map((r) => r.recipient.id)).toEqual([
      'rec-1',
    ]);
    expect(filterBulkRosterRows(rows, { search: 'SIGN_BULK_DISPATCH_FAILED' }).map((r) => r.recipient.id)).toEqual([
      'rec-4',
    ]);
    expect(filterBulkRosterRows(rows, { search: '0881234568' }).map((r) => r.recipient.id)).toEqual([
      'rec-3',
    ]);
  });

  it('builds group Zalo/SMS and Email reminders with overflow truncation and zero forbidden copy', () => {
    const rows = buildBulkRosterRows({ recipients, envelopes });

    const zaloVi = buildBulkRosterGroupReminder({
      batchTitle: 'Phụ lục nội quy Q4',
      statusGroup: 'waiting',
      channel: 'zalo_sms',
      rows,
      branchLabel: 'CN HN',
      locale: 'vi',
    });
    expect(zaloVi.recipientCount).toBe(1);
    expect(zaloVi.body).toContain('Phụ lục nội quy Q4');
    expect(zaloVi.body).toContain('CN HN');
    expect(zaloVi.body).toContain('Trần Thị Bình');
    expect(zaloVi.body).not.toMatch(/[—–]|trợ lý|assistant|Crove/i);

    const emailEn = buildBulkRosterGroupReminder({
      batchTitle: 'Q4 Policy Addendum',
      templateTitle: 'Policy Template',
      statusGroup: 'dispatch_failed',
      channel: 'email',
      rows,
      locale: 'en',
    });
    expect(emailEn.recipientCount).toBe(1);
    expect(emailEn.body).toContain('Subject:');
    expect(emailEn.body).toContain('Phạm Văn Dũng');
    expect(emailEn.body).toContain('Delivery failed');

    const manyWaiting = Array.from({ length: 5 }, (_, i) =>
      makeRecipient({
        id: `w-${String(i)}`,
        rowIndex: i + 1,
        recipientName: `User ${String(i + 1)}`,
        envelopeId: `env-w-${String(i)}`,
        status: 'sent',
      }),
    );
    const waitingEnvelopes = manyWaiting.map((r) =>
      makeEnvelope({ id: r.envelopeId ?? '', status: 'sent' }),
    );
    const overflow = buildBulkRosterGroupReminder({
      batchTitle: 'Batch',
      statusGroup: 'waiting',
      channel: 'zalo_sms',
      rows: buildBulkRosterRows({ recipients: manyWaiting, envelopes: waitingEnvelopes }),
      locale: 'en',
      maxListedNames: 2,
    });
    expect(overflow.listedCount).toBe(2);
    expect(overflow.overflowCount).toBe(3);
    expect(overflow.body).toContain('+3 more');
  });
});

describe('eSign Slice 71: formula-safe CSV & escaped printable HTML attendance sheet', () => {
  it('neutralizes spreadsheet formula prefixes including after leading whitespace', () => {
    expect(neutralizeBulkRosterCsvValue('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeBulkRosterCsvValue('  =HYPERLINK("http://bad")')).toBe('\'  =HYPERLINK("http://bad")');
    expect(neutralizeBulkRosterCsvValue('\t+1+1')).toBe("'\t+1+1");
    expect(neutralizeBulkRosterCsvValue('-2+3')).toBe("'-2+3");
    expect(neutralizeBulkRosterCsvValue('@cmd')).toBe("'@cmd");
    expect(neutralizeBulkRosterCsvValue('\r=1')).toBe("'\r=1");
    expect(neutralizeBulkRosterCsvValue('Nguyễn Văn An')).toBe('Nguyễn Văn An');

    const rows = buildBulkRosterRows({
      recipients: [
        makeRecipient({
          id: 'csv-1',
          rowIndex: 1,
          recipientName: '  =cmd|"/c calc"!A0',
          recipientEmail: 'safe@example.com',
          status: 'sent',
        }),
      ],
    });
    const csv = buildBulkRosterAttendanceCsv({
      batchTitle: '+Danger Batch, Q4',
      rows,
      locale: 'en',
      statusLabel: (s) => s,
      dispatchStatusLabel: (s) => s,
      unassignedBranchLabel: 'Unassigned',
    });
    expect(csv.startsWith(BULK_ROSTER_CSV_UTF8_BOM)).toBe(true);
    expect(csv).toContain('"\'+Danger Batch, Q4"');
    expect(csv).toContain('"\'  =cmd|""/c calc""!A0"');
    expect(bulkRosterCsvFilename(BATCH_ID, 'CN Q1')).toBe('ludy-bulk-roster-01950000-cn-q1.csv');
  });

  it('escapes all HTML in printable attendance sheet and omits vy-box styles/markup when vyNote is absent', () => {
    const rows = buildBulkRosterRows({
      recipients: [
        makeRecipient({
          id: 'xss-1',
          rowIndex: 1,
          recipientName: '<script>alert("xss")</script>',
          recipientEmail: 'a&b@example.com',
          status: 'sent',
        }),
      ],
    });
    const summary = computeBulkRosterSummary(rows);

    const htmlNoVy = buildBulkRosterPrintableHtml({
      batchTitle: '<img src=x onerror=alert(1)>',
      templateTitle: 'Template & "Quotes"',
      generatedAtLabel: '12/12/2026',
      branchFilterLabel: 'All',
      statusFilterLabel: 'All',
      summary,
      rows,
      locale: 'en',
      statusLabel: (s) => s,
      unassignedBranchLabel: 'Unassigned',
    });

    expect(htmlNoVy).not.toContain('<script>');
    expect(htmlNoVy).not.toContain('<img src=x');
    expect(htmlNoVy).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(htmlNoVy).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(htmlNoVy).not.toContain('vy-box');

    const htmlWithVy = buildBulkRosterPrintableHtml({
      batchTitle: 'Safe Batch',
      templateTitle: 'Template',
      generatedAtLabel: '12/12/2026',
      branchFilterLabel: 'All',
      statusFilterLabel: 'All',
      summary,
      rows,
      locale: 'vi',
      statusLabel: (s) => s,
      unassignedBranchLabel: 'Chưa gắn nhóm',
      vyNote: 'Nhắc ký <b>khẩn</b>',
    });
    expect(htmlWithVy).toContain('<section class="vy-box">');
    expect(htmlWithVy).toContain('Nhắc ký &lt;b&gt;khẩn&lt;/b&gt;');
  });

  it('opens printable sheet via window.open + opener=null + location.replace with 60s revoke and fallback only when blocked', () => {
    vitest.useFakeTimers();
    const createObjectURL = vitest.fn(() => 'blob:ludy-test-url');
    const revokeObjectURL = vitest.fn();
    vitest.stubGlobal('URL', { createObjectURL, revokeObjectURL });

    const replace = vitest.fn();
    const fakeWin: { opener: unknown; location: { replace: typeof replace } } = {
      opener: { existing: true },
      location: { replace },
    };
    const openSpy = vitest.fn<() => typeof fakeWin | null>(() => fakeWin);
    const clickSpy = vitest.fn();
    const removeSpy = vitest.fn();
    const appendSpy = vitest.fn();
    const createElementSpy = vitest.fn(() => ({
      href: '',
      download: '',
      style: { display: '' },
      click: clickSpy,
      remove: removeSpy,
    }));
    vitest.stubGlobal('window', { open: openSpy });
    vitest.stubGlobal('document', {
      createElement: createElementSpy,
      body: { append: appendSpy },
    });

    const opened = openBulkRosterPrintableSheet('<html></html>', 'fallback.html');
    expect(opened).toBe(true);
    expect(openSpy).toHaveBeenCalledWith('', '_blank');
    expect(fakeWin.opener).toBeNull();
    expect(replace).toHaveBeenCalledWith('blob:ludy-test-url');
    expect(clickSpy).not.toHaveBeenCalled();

    vitest.advanceTimersByTime(BULK_ROSTER_PRINT_REVOKE_MS - 1);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vitest.advanceTimersByTime(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:ludy-test-url');

    // Popup blocked -> <a download> fallback
    openSpy.mockReturnValueOnce(null);
    const fallbackOpened = openBulkRosterPrintableSheet('<html></html>', 'fallback.html');
    expect(fallbackOpened).toBe(false);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);

    vitest.useRealTimers();
    vitest.unstubAllGlobals();
  });
});

describe('eSign Slice 71: SignBulkRosterPanel SSR, AI-off, viewer gating, i18n parity & route preservation', () => {
  const sampleRecipients: SignBulkRecipientSummary[] = [
    makeRecipient({
      id: 'ssr-1',
      rowIndex: 1,
      recipientName: '[CN HN] Nguyễn Văn An',
      recipientEmail: 'an@example.com',
      envelopeId: 'env-ssr-1',
      status: 'sent',
    }),
    makeRecipient({
      id: 'ssr-2',
      rowIndex: 2,
      recipientName: 'HCM | Trần Thị Bình',
      recipientEmail: 'binh@example.com',
      envelopeId: null,
      status: 'failed',
      errorCode: 'SIGN_BULK_DISPATCH_FAILED',
    }),
  ];

  const sampleEnvelopes: SignEnvelopeSummary[] = [
    makeEnvelope({
      id: 'env-ssr-1',
      status: 'completed',
      completedAt: '2026-12-12T04:00:00.000Z',
    }),
  ];

  it('renders panel cleanly in VI and EN, enforces canManage on branch edit & Vy trigger, and handles AI off', () => {
    const viHtml = renderPanelHtml(
      <SignBulkRosterPanel
        batch={makeBatch()}
        templateTitle="Mẫu phụ lục Q4"
        recipients={sampleRecipients}
        canManage
        slug="demo"
        formatRecipientError={(code) => code}
        envelopesOverride={sampleEnvelopes}
      />,
      'vi',
    );
    expect(viHtml).toContain('data-testid="sign-bulk-roster-panel"');
    expect(viHtml).toContain('data-testid="sign-bulk-roster-progress-bar"');
    expect(viHtml).toContain('data-testid="sign-bulk-roster-refresh-btn"');
    expect(viHtml).toContain('data-testid="sign-bulk-roster-copy-zalo-btn"');
    expect(viHtml).toContain('data-testid="sign-bulk-roster-copy-email-btn"');
    expect(viHtml).toContain('data-testid="sign-bulk-roster-export-csv-btn"');
    expect(viHtml).toContain('data-testid="sign-bulk-roster-print-btn"');
    expect(viHtml).toContain('data-testid="sign-bulk-roster-vy-draft-btn"');
    expect(viHtml).toContain('data-testid="sign-bulk-roster-edit-branch-1"');
    expect(viHtml).toContain('CN HN');
    expect(viHtml).toContain('HCM');

    // Viewer role (even with AI ready) cannot edit branch tags and has Vy button blocked.
    const viewerHtml = renderPanelHtml(
      <SignBulkRosterPanel
        batch={makeBatch()}
        templateTitle="Q4 Addendum"
        recipients={sampleRecipients}
        canManage={false}
        slug="demo"
        formatRecipientError={(code) => code}
        envelopesOverride={sampleEnvelopes}
      />,
      'en',
    );
    expect(viewerHtml).not.toContain('data-testid="sign-bulk-roster-edit-branch-1"');
    expect(viewerHtml).toContain('aria-disabled="true"');

    // AI off for manager blocks Vy button and renders deterministic notice.
    mockAiAvailability = { status: 'off', resetAt: null, percent: null };
    const aiOffHtml = renderPanelHtml(
      <SignBulkRosterPanel
        batch={makeBatch()}
        templateTitle="Q4 Addendum"
        recipients={sampleRecipients}
        canManage
        slug="demo"
        formatRecipientError={(code) => code}
        envelopesOverride={sampleEnvelopes}
      />,
      'en',
    );
    expect(aiOffHtml).toContain('data-testid="sign-bulk-roster-ai-off-notice"');
    expect(aiOffHtml).toContain('aria-disabled="true"');
  });

  it('maintains exact VI/EN i18n parity, <= 140 char inline limits, and preserves sign-bulk.tsx testids', () => {
    const viSection = viCatalog.sign.bulkRoster as Record<string, unknown>;
    const enSection = en.sign.bulkRoster as Record<string, unknown>;
    const viLeaves = collectLeafEntries(viSection);
    const enLeaves = collectLeafEntries(enSection);

    expect(viLeaves.map(([k]) => k)).toEqual(enLeaves.map(([k]) => k));
    expect(viLeaves.length).toBeGreaterThan(30);

    const disclosureSuffix = /(?:Info|Help|Legal|Popover|Details|Body|Disclaimer|Checklist)$/;
    for (const [key, value] of [...viLeaves, ...enLeaves]) {
      expect(value.trim().length).toBeGreaterThan(0);
      expect(value).not.toMatch(/[—–]/);
      expect(value).not.toMatch(/trợ lý|\bassistant\b|\bCrove\b/i);
      const leaf = key.slice(key.lastIndexOf('.') + 1);
      if (!disclosureSuffix.test(leaf)) {
        expect(value.length).toBeLessThanOrEqual(140);
      }
    }

    const routeSrc = readFileSync(new URL('../src/routes/sign-bulk.tsx', import.meta.url), 'utf8');
    expect(routeSrc).toContain('SignBulkRosterPanel');
    for (const testId of [
      'sign-bulk-detail-summary',
      'sign-bulk-batch-status',
      'sign-bulk-retry-failed-btn',
      'sign-bulk-cancel-batch-btn',
      'sign-bulk-export-all-csv-btn',
      'sign-bulk-export-failed-csv-btn',
      'sign-bulk-filter-all',
      'sign-bulk-minted-link-box',
    ]) {
      expect(routeSrc).toContain(testId);
    }
  });
});
