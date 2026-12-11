// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 49 contract obligation task reminders (#8022).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  TASK_CHECKLIST_STEPS_MAX,
  type SignEnvelopeObligationRecordContract,
  type SignObligationRenewalListItem,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { OPEN_TASK_STATUSES } from '../src/lib/agents.ts';
import {
  buildRenewalObligationTaskInput,
  buildSingleMilestoneTaskInput,
  isDuplicateOpenObligationTask,
  selectUpcomingRenewalEntries,
} from '../src/lib/sign-obligation-tasks.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      className,
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      className?: string;
    }) =>
      createElement(
        'a',
        {
          href: to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? ''),
          ...(className ? { className } : {}),
        },
        children,
      ),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const passthrough = ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('div', rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-mock-dialog': 'open' }, children) : null,
    DialogContent: passthrough,
    DialogHeader: passthrough,
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
    DialogFooter: passthrough,
  };
});

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => `https://api.example.test${path}`,
  serverOrigin: () => 'https://api.example.test',
}));

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: {},
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC(),
    client: {
      tasks: {
        list: vi.fn(() => Promise.resolve([])),
        create: vi.fn(() => Promise.resolve({ taskId: '01900000-0000-7000-8000-000000000999' })),
      },
    },
    errorMessage: (e: unknown) => String(e),
  };
});

const { SignBatchObligationTasksDialog, SignObligationRowTaskButton } = await import(
  '../src/components/sign/sign-obligation-task-button.tsx'
);

const ORG_ID = '01900000-0000-7000-8000-000000000099';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function makeEntry(overrides: {
  id: string;
  title: string;
  counterpartyName?: string | null;
  expiryDate?: string | null;
  renewalNoticeDate?: string | null;
  daysUntilNotice?: number | null;
  daysUntilExpiry?: number | null;
  pendingObligationCount?: number;
  overdueObligationCount?: number;
  nextObligationDueDate?: string | null;
  supersededAt?: string | null;
  supersededByEnvelopeId?: string | null;
  obligations?: SignEnvelopeObligationRecordContract['obligations'];
}): SignObligationRenewalListItem {
  const obligation: SignEnvelopeObligationRecordContract = {
    id: `01900000-0000-7000-8000-${overrides.id.slice(-12)}`,
    orgId: ORG_ID,
    envelopeId: overrides.id,
    status: 'confirmed',
    counterpartyName: overrides.counterpartyName ?? 'Công ty TNHH Minh Anh',
    effectiveDate: '2026-01-01',
    expiryDate: overrides.expiryDate === undefined ? '2027-01-15' : overrides.expiryDate,
    renewalNoticeDays: 30,
    autoRenew: true,
    contractValue: '24000000',
    currency: 'VND',
    obligations: overrides.obligations ?? [
      {
        id: 'obl-1',
        title: 'Thanh toán đợt 1',
        dueDate: '2026-12-20',
        status: 'pending',
        completedAt: null,
        pageNumber: 2,
        quoteExcerpt: 'Thanh toán đợt 1 trước 20/12/2026',
        proposedByAi: false,
      },
      {
        id: 'obl-2',
        title: 'Bàn giao biên bản',
        dueDate: '2026-11-15',
        status: 'completed',
        completedAt: '2026-11-14T00:00:00Z',
        pageNumber: 3,
        quoteExcerpt: null,
        proposedByAi: false,
      },
    ],
    proposal: null,
    promptVersion: null,
    confirmedBy: ORG_ID,
    confirmedAt: '2026-11-21T01:00:00Z',
    ...(overrides.supersededAt !== undefined ? { supersededAt: overrides.supersededAt } : {}),
    ...(overrides.supersededByEnvelopeId !== undefined
      ? { supersededByEnvelopeId: overrides.supersededByEnvelopeId }
      : {}),
    createdBy: ORG_ID,
    createdAt: '2026-11-21T00:00:00Z',
    updatedAt: '2026-11-21T00:00:00Z',
  };

  return {
    envelope: {
      id: overrides.id,
      title: overrides.title,
      status: 'completed',
      routingMode: 'parallel',
      sourceKind: 'standalone',
      sourceId: null,
      sourceFileId: '01900000-0000-7000-8000-000000000020',
      inspectStatus: 'passed',
      sealStatus: 'sealed',
      certificateCode: 'CS-2026-ABCD-1234',
      pageCount: 2,
      expiresAt: null,
      sentAt: '2026-11-20T00:00:00Z',
      completedAt: '2026-11-21T00:00:00Z',
      voidedAt: null,
      expiredAt: null,
      version: 2,
      createdBy: ORG_ID,
      createdAt: '2026-11-20T00:00:00Z',
      updatedAt: '2026-11-21T00:00:00Z',
      signerSummary: { total: 1, signed: 1, waitingForMe: false },
    },
    obligation,
    renewalNoticeDate: overrides.renewalNoticeDate === undefined ? '2026-12-16' : overrides.renewalNoticeDate,
    daysUntilNotice: overrides.daysUntilNotice === undefined ? 5 : overrides.daysUntilNotice,
    daysUntilExpiry: overrides.daysUntilExpiry === undefined ? 35 : overrides.daysUntilExpiry,
    pendingObligationCount: overrides.pendingObligationCount ?? 1,
    overdueObligationCount: overrides.overdueObligationCount ?? 0,
    nextObligationDueDate: overrides.nextObligationDueDate === undefined ? '2026-12-20' : overrides.nextObligationDueDate,
  };
}

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en', qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('sign-obligation-tasks pure helpers (#8022)', () => {
  it('buildRenewalObligationTaskInput picks earliest due date, caps checklist, and generates deterministic UUID idempotencyKey', () => {
    const manyPending = Array.from({ length: TASK_CHECKLIST_STEPS_MAX + 5 }, (_, idx) => ({
      id: `m-${idx + 1}`,
      title: `Nghĩa vụ số ${idx + 1}`,
      dueDate: '2026-12-25',
      status: 'pending' as const,
      completedAt: null,
      pageNumber: 1,
      quoteExcerpt: null,
      proposedByAi: false,
    }));
    const entry = makeEntry({
      id: '01900000-0000-7000-8000-000000000001',
      title: 'Hợp đồng dịch vụ Minh Anh',
      renewalNoticeDate: '2026-12-16',
      nextObligationDueDate: '2026-12-20',
      expiryDate: '2027-01-15',
      pendingObligationCount: manyPending.length,
      overdueObligationCount: 2,
      obligations: manyPending,
    });

    const viTask = buildRenewalObligationTaskInput(entry, {
      slug: 'acme',
      timeZone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    const viTaskRepeat = buildRenewalObligationTaskInput(entry, {
      slug: 'acme',
      timeZone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });
    const enTask = buildRenewalObligationTaskInput(entry, {
      slug: 'acme',
      timeZone: 'Asia/Ho_Chi_Minh',
      locale: 'en',
    });

    expect(viTask.title).toBe('[Hợp đồng] Theo dõi nghĩa vụ: Hợp đồng dịch vụ Minh Anh');
    expect(viTask.title.length).toBeLessThanOrEqual(300);
    expect(enTask.title).toBe('[Contract] Track obligations: Hợp đồng dịch vụ Minh Anh');
    expect(viTask.assigneePositionId).toBeNull();
    expect(viTask.due).toBe('2026-12-16T16:59:00.000Z');
    expect(viTask.description).toContain('Đối tác: Công ty TNHH Minh Anh');
    expect(viTask.description).toContain('2026-12-16');
    expect(viTask.description).toContain('2027-01-15');
    expect(viTask.description).toContain('/o/acme/sign/envelopes/01900000-0000-7000-8000-000000000001');
    expect(viTask.checklist).toHaveLength(TASK_CHECKLIST_STEPS_MAX);
    expect(viTask.idempotencyKey).toMatch(UUID_RE);
    expect(viTask.idempotencyKey).toBe(viTaskRepeat.idempotencyKey);
  });

  it('buildSingleMilestoneTaskInput builds a focused task with due date, quote, and envelope link', () => {
    const task = buildSingleMilestoneTaskInput({
      envelopeId: '01900000-0000-7000-8000-000000000002',
      envelopeTitle: 'Hợp đồng thuê văn phòng',
      counterpartyName: 'Công ty Bất động sản Sao Mai',
      milestone: {
        id: 'obl-pay-1',
        title: 'Thanh toán tiền thuê quý 1',
        dueDate: '2027-01-05',
        pageNumber: 3,
        quoteExcerpt: 'Bên thuê thanh toán trước ngày 05/01/2027',
      },
      slug: 'acme',
      timeZone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });

    expect(task.title).toBe('[Hợp đồng] Thanh toán tiền thuê quý 1 (Hợp đồng thuê văn phòng)');
    expect(task.due).toBe('2027-01-05T16:59:00.000Z');
    expect(task.description).toContain('Công ty Bất động sản Sao Mai');
    expect(task.description).toContain('Trang trích dẫn: 3');
    expect(task.description).toContain('/o/acme/sign/envelopes/01900000-0000-7000-8000-000000000002');
    expect(task.idempotencyKey).toMatch(UUID_RE);
  });

  it('selectUpcomingRenewalEntries skips superseded contracts and includes overdue or <=30d items', () => {
    const superseded = makeEntry({
      id: '01900000-0000-7000-8000-000000000010',
      title: 'Hợp đồng cũ đã thay thế',
      daysUntilNotice: 2,
      daysUntilExpiry: 10,
      overdueObligationCount: 1,
      supersededAt: '2026-12-01T00:00:00Z',
    });
    const overdue = makeEntry({
      id: '01900000-0000-7000-8000-000000000011',
      title: 'Hợp đồng quá hạn nghĩa vụ',
      daysUntilNotice: 90,
      daysUntilExpiry: 120,
      overdueObligationCount: 1,
      nextObligationDueDate: '2026-12-01',
    });
    const noticeSoon = makeEntry({
      id: '01900000-0000-7000-8000-000000000012',
      title: 'Hợp đồng sắp đến hạn báo trước',
      daysUntilNotice: 15,
      daysUntilExpiry: 45,
      overdueObligationCount: 0,
      nextObligationDueDate: '2027-05-01',
      obligations: [],
    });
    const milestoneSoon = makeEntry({
      id: '01900000-0000-7000-8000-000000000013',
      title: 'Hợp đồng có mốc sắp đến hạn',
      daysUntilNotice: 100,
      daysUntilExpiry: 130,
      overdueObligationCount: 0,
      nextObligationDueDate: '2026-12-25',
      obligations: [],
    });
    const farFuture = makeEntry({
      id: '01900000-0000-7000-8000-000000000014',
      title: 'Hợp đồng còn rất lâu',
      daysUntilNotice: 180,
      daysUntilExpiry: 210,
      overdueObligationCount: 0,
      nextObligationDueDate: '2027-06-15',
      obligations: [],
    });

    const selected = selectUpcomingRenewalEntries(
      [superseded, overdue, noticeSoon, milestoneSoon, farFuture],
      { withinDays: 30, todayIso: '2026-12-11' },
    );

    expect(selected.map((item) => item.envelope.id)).toEqual([
      overdue.envelope.id,
      noticeSoon.envelope.id,
      milestoneSoon.envelope.id,
    ]);
  });

  it('isDuplicateOpenObligationTask matches open tasks case-insensitively and ignores closed tasks', () => {
    const existing = [
      { title: '  [Hợp đồng]  Theo dõi nghĩa vụ: Hợp đồng dịch vụ Minh Anh  ', status: 'todo' },
      { title: '[Hợp đồng] Theo dõi nghĩa vụ: Hợp đồng đã đóng', status: 'done' },
      { title: '[Hợp đồng] Theo dõi nghĩa vụ: Hợp đồng đã hủy', status: 'cancelled' },
    ];

    expect(
      isDuplicateOpenObligationTask(existing, '[hợp đồng] theo dõi nghĩa vụ: hợp đồng dịch vụ minh anh'),
    ).toBe(true);
    expect(
      isDuplicateOpenObligationTask(existing, '[Hợp đồng] Theo dõi nghĩa vụ: Hợp đồng đã đóng'),
    ).toBe(false);
    expect(
      isDuplicateOpenObligationTask(existing, '[Hợp đồng] Theo dõi nghĩa vụ: Hợp đồng đã hủy'),
    ).toBe(false);
    expect(isDuplicateOpenObligationTask(existing, '   ')).toBe(false);
  });
});

describe('sign-obligation-tasks UI SSR & i18n (#8022)', () => {
  it('renders SignObligationRowTaskButton in VI and EN with mobile touch target classes', () => {
    const entry = makeEntry({
      id: '01900000-0000-7000-8000-000000000021',
      title: 'Hợp đồng cung cấp phần mềm',
    });
    const taskInput = buildRenewalObligationTaskInput(entry, {
      slug: 'acme',
      timeZone: 'Asia/Ho_Chi_Minh',
      locale: 'vi',
    });

    const htmlVi = renderWithIntl(
      <SignObligationRowTaskButton slug="acme" taskInput={taskInput} testId="row-task-btn" />,
      'vi',
    );
    expect(htmlVi).toContain('Tạo việc theo dõi');
    expect(htmlVi).toContain('min-h-11 sm:min-h-9');
    expect(htmlVi).toContain('max-md:min-h-11');
    expect(htmlVi).toContain('data-testid="row-task-btn"');

    const htmlEn = renderWithIntl(
      <SignObligationRowTaskButton slug="acme" taskInput={taskInput} />,
      'en',
    );
    expect(htmlEn).toContain('Create follow-up task');
  });

  it('renders SignBatchObligationTasksDialog preview listing candidates and duplicate skip badges', () => {
    const first = makeEntry({
      id: '01900000-0000-7000-8000-000000000031',
      title: 'Hợp đồng Minh Anh',
      daysUntilNotice: 5,
    });
    const second = makeEntry({
      id: '01900000-0000-7000-8000-000000000032',
      title: 'Hợp đồng Sao Mai',
      daysUntilNotice: 10,
    });

    const qc = new QueryClient();
    qc.setQueryData(['tasks', 'list', { status: [...OPEN_TASK_STATUSES] }], [
      {
        id: '01900000-0000-7000-8000-000000000888',
        title: '[Hợp đồng] Theo dõi nghĩa vụ: Hợp đồng Minh Anh',
        status: 'todo',
      },
    ]);

    const htmlVi = renderWithIntl(
      <SignBatchObligationTasksDialog slug="acme" entries={[first, second]} defaultOpen />,
      'vi',
      qc,
    );

    expect(htmlVi).toContain('Tạo việc cho nghĩa vụ sắp đến hạn (2)');
    expect(htmlVi).toContain('sign-batch-obligation-tasks-dialog');
    expect(htmlVi).toContain('[Hợp đồng] Theo dõi nghĩa vụ: Hợp đồng Minh Anh');
    expect(htmlVi).toContain('[Hợp đồng] Theo dõi nghĩa vụ: Hợp đồng Sao Mai');
    expect(htmlVi).toContain('Bỏ qua (đã có)');
    expect(htmlVi).toContain('Sẽ tạo');
    expect(htmlVi).toContain('Tạo 1 việc');

    const emptyHtml = renderWithIntl(<SignBatchObligationTasksDialog slug="acme" entries={[]} />, 'vi', qc);
    expect(emptyHtml).toBe('');
  });

  it('keeps VI and EN sign.obligationTasks keys aligned with zero em dashes', () => {
    const viKeys = Object.keys(viCatalog.sign.obligationTasks).sort();
    const enKeys = Object.keys(en.sign.obligationTasks).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      const viVal = (viCatalog.sign.obligationTasks as Record<string, string>)[key] ?? '';
      const enVal = (en.sign.obligationTasks as Record<string, string>)[key] ?? '';
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
