// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for eSign Wave 11 / Package AN / Slice 56 (#8072):
//   - summarizeSignerProgressByStaff grouping, sorting, urgent/remindable counts, and fallback label
//   - filterSignerProgressByStaff ('all', '__system__', and specific staff UUID)
//   - SignSignerProgressPanelView staff filter dropdown, "Only my contracts" toggle, per-staff strip,
//     and sender attribution fallback
//   - VI/EN i18n parity for sign.signerProgress staff tracking keys
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type { SignEnvelopeSignerProgressResult, SignSignerProgressItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vitest.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      'data-testid'?: string;
    }) => {
      const resolved = params
        ? Object.entries(params).reduce((acc, [k, v]) => acc.replace(`$${k}`, v), to)
        : to;
      return h('a', { href: resolved, 'data-testid': rest['data-testid'] }, children);
    },
  };
});

vitest.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      h(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('h2'),
    DialogTitle: wrap('h2'),
  };
});

vitest.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vitest.fn(),
  apiErrorFromResponse: vitest.fn(),
  retryWhileBusy: vitest.fn(),
  getCurrentOrg: () => 'demo',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  return {
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
  };
});

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    getSignerProgress: vitest.fn(),
    remindEnvelope: vitest.fn(),
  },
}));

import { SignSignerProgressPanelView } from '../src/components/sign-signer-progress-panel.tsx';
import {
  SIGNER_PROGRESS_STAFF_ALL,
  filterSignerProgressByStaff,
  summarizeSignerProgressByStaff,
} from '../src/lib/sign-signer-progress-staff.ts';

function renderVi(node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

const STAFF_LAN = '01900000-0000-7000-8000-00000000a001';
const STAFF_MINH = '01900000-0000-7000-8000-00000000a002';

const SAMPLE_ITEMS: SignSignerProgressItem[] = [
  {
    signerId: '01900000-0000-7000-8000-000000000001',
    envelopeId: '01900000-0000-7000-8000-000000000101',
    envelopeTitle: 'Hop dong Dich vu 2026',
    envelopeStatus: 'sent',
    signerName: 'Pham Thi Sap Het Han',
    signerEmail: 'expiring@example.com',
    signerRole: 'signer',
    signerStatus: 'pending',
    deliveryMode: 'email',
    bucket: 'expiring_soon',
    hasEmail: true,
    hasZalo: true,
    autoPaused: false,
    viewedAt: null,
    signedAt: null,
    lastRemindedAt: null,
    expiresAt: '2026-12-12T08:00:00.000Z',
    createdBy: STAFF_LAN,
    createdByName: 'Nguyen Thi Lan',
  },
  {
    signerId: '01900000-0000-7000-8000-000000000002',
    envelopeId: '01900000-0000-7000-8000-000000000102',
    envelopeTitle: 'Bao gia Goi Pro',
    envelopeStatus: 'in_progress',
    signerName: 'Tran Thi Da Mo',
    signerEmail: 'opened@example.com',
    signerRole: 'signer',
    signerStatus: 'viewed',
    deliveryMode: 'email',
    bucket: 'opened_not_signed',
    hasEmail: true,
    hasZalo: false,
    autoPaused: false,
    viewedAt: '2026-12-10T06:00:00.000Z',
    signedAt: null,
    lastRemindedAt: null,
    expiresAt: '2026-12-20T08:00:00.000Z',
    createdBy: STAFF_LAN,
    createdByName: 'Nguyen Thi Lan',
  },
  {
    signerId: '01900000-0000-7000-8000-000000000003',
    envelopeId: '01900000-0000-7000-8000-000000000103',
    envelopeTitle: 'Phu luc Gia han',
    envelopeStatus: 'in_progress',
    signerName: 'Le Van Da Ky',
    signerEmail: 'signed@example.com',
    signerRole: 'signer',
    signerStatus: 'signed',
    deliveryMode: 'email',
    bucket: 'signed',
    hasEmail: true,
    hasZalo: true,
    autoPaused: true,
    viewedAt: '2026-12-10T05:00:00.000Z',
    signedAt: '2026-12-10T07:00:00.000Z',
    lastRemindedAt: null,
    expiresAt: null,
    createdBy: STAFF_MINH,
    createdByName: 'Tran Van Minh',
  },
  {
    signerId: '01900000-0000-7000-8000-000000000004',
    envelopeId: '01900000-0000-7000-8000-000000000104',
    envelopeTitle: 'Hop dong Cu Khong Ro Nguoi Gui',
    envelopeStatus: 'sent',
    signerName: 'Khach Cu',
    signerEmail: null,
    signerRole: 'signer',
    signerStatus: 'pending',
    deliveryMode: 'link',
    bucket: 'not_opened',
    hasEmail: false,
    hasZalo: false,
    autoPaused: false,
    viewedAt: null,
    signedAt: null,
    lastRemindedAt: null,
    expiresAt: null,
    createdBy: null,
    createdByName: null,
  },
];

const SAMPLE_PROGRESS: SignEnvelopeSignerProgressResult = {
  expiringWithinHours: 72,
  counts: {
    all: 4,
    not_opened: 1,
    opened_not_signed: 1,
    expiring_soon: 1,
    signed: 1,
  },
  items: SAMPLE_ITEMS,
};

describe('eSign Slice 56 signer progress staff helpers (#8072)', () => {
  it('groups and sorts staff summaries with urgent, remindable, and fallback labels', () => {
    const summaries = summarizeSignerProgressByStaff(SAMPLE_ITEMS, 'Hệ thống / Thành viên cũ');
    expect(summaries).toEqual([
      {
        staffKey: STAFF_LAN,
        staffId: STAFF_LAN,
        displayName: 'Nguyen Thi Lan',
        totalPending: 2,
        urgentCount: 2,
        remindableCount: 2,
      },
      {
        staffKey: STAFF_MINH,
        staffId: STAFF_MINH,
        displayName: 'Tran Van Minh',
        totalPending: 1,
        urgentCount: 0,
        remindableCount: 0,
      },
      {
        staffKey: '__system__',
        staffId: null,
        displayName: 'Hệ thống / Thành viên cũ',
        totalPending: 1,
        urgentCount: 0,
        remindableCount: 1,
      },
    ]);
  });

  it('filters signer progress items by all, specific staff id, and __system__ fallback', () => {
    expect(filterSignerProgressByStaff(SAMPLE_ITEMS, SIGNER_PROGRESS_STAFF_ALL)).toHaveLength(4);

    const lanItems = filterSignerProgressByStaff(SAMPLE_ITEMS, STAFF_LAN);
    expect(lanItems.map((item) => item.signerId)).toEqual([
      '01900000-0000-7000-8000-000000000001',
      '01900000-0000-7000-8000-000000000002',
    ]);

    const systemItems = filterSignerProgressByStaff(SAMPLE_ITEMS, '__system__');
    expect(systemItems.map((item) => item.signerId)).toEqual([
      '01900000-0000-7000-8000-000000000004',
    ]);
  });
});

describe('SignSignerProgressPanelView staff filter & summary strip SSR (#8072)', () => {
  it('renders mine toggle, staff select, per-staff summary strip, and row sender attribution with fallback', () => {
    const html = renderVi(
      <SignSignerProgressPanelView
        slug="demo"
        canWriteSign={true}
        data={SAMPLE_PROGRESS}
        isLoading={false}
        isError={false}
        bucketFilter="all"
        onBucketFilterChange={() => {}}
        remindingSignerId={null}
        onRemind={() => {}}
        staffFilter={SIGNER_PROGRESS_STAFF_ALL}
        onStaffFilterChange={() => {}}
        currentUserId={STAFF_LAN}
      />,
    );

    expect(html).toContain('data-testid="signer-progress-mine-btn"');
    expect(html).toContain('Chỉ hợp đồng của tôi');
    expect(html).toContain('data-testid="signer-progress-staff-select"');
    expect(html).toContain('Tất cả nhân viên');
    expect(html).toContain('Nguyen Thi Lan (2)');
    expect(html).toContain('data-testid="signer-progress-staff-strip"');
    expect(html).toContain(`data-testid="signer-progress-staff-card-${STAFF_LAN}"`);
    expect(html).toContain('2 chờ ký');
    expect(html).toContain('2 cần chú ý');
    expect(html).toContain('2 nhắc được');
    expect(html).toContain('Phụ trách: Nguyen Thi Lan');
    expect(html).toContain('Phụ trách: Hệ thống / Thành viên cũ');
  });

  it('filters visible rows when a specific staff member is selected while keeping full staff strip', () => {
    const html = renderVi(
      <SignSignerProgressPanelView
        slug="demo"
        canWriteSign={true}
        data={SAMPLE_PROGRESS}
        isLoading={false}
        isError={false}
        bucketFilter="all"
        onBucketFilterChange={() => {}}
        remindingSignerId={null}
        onRemind={() => {}}
        staffFilter={STAFF_LAN}
        onStaffFilterChange={() => {}}
        currentUserId={STAFF_LAN}
      />,
    );

    expect(html).toMatch(/aria-pressed="true"[^>]*data-testid="signer-progress-mine-btn"/);
    expect(html).toContain('data-testid="signer-progress-row-01900000-0000-7000-8000-000000000001"');
    expect(html).not.toContain('data-testid="signer-progress-row-01900000-0000-7000-8000-000000000003"');
    expect(html).toContain(`data-testid="signer-progress-staff-card-${STAFF_MINH}"`);
  });

  it('maintains VI and EN i18n parity for sign.signerProgress staff keys', () => {
    const viKeys = Object.keys(vi.sign.signerProgress).sort();
    const enKeys = Object.keys(en.sign.signerProgress).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of [
      'mineButton',
      'staffFilterLabel',
      'staffAllOption',
      'staffOptionWithCount',
      'staffFallback',
      'staffStripLabel',
      'staffPendingCount',
      'staffUrgentCount',
      'staffRemindableCount',
      'senderLabel',
      'emptyStaffTitle',
      'emptyStaffHint',
    ] as const) {
      expect(vi.sign.signerProgress[key].trim().length).toBeGreaterThan(0);
      expect(en.sign.signerProgress[key].trim().length).toBeGreaterThan(0);
    }
  });
});
