// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 80 (#8502): the template library tidy-up panel. Each flag (unused in the window,
// low completion, near-duplicate titles with Vietnamese marks folded, a signer role with no signature field through
// Slice 74's per-role check), the bounded title compare, the permission fallback (no analytics: usage hidden, title
// and role flags kept), viewer mode (no keep or archive), the AI off path of Vy's field check and the catalog shape.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import type { SignAnalyticsSummaryResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  TIDY_COMPARE_CAP,
  buildTidyReport,
  findNearDuplicateTitles,
  foldTidyTitle,
  isNearDuplicateTitle,
  isTidyForbiddenError,
  isTidyLowCompletion,
  isTidyUnused,
  mapWithConcurrency,
  tidyTitleTokens,
  tidyUsageByTemplate,
  type TidyTemplateInput,
} from '../src/lib/sign-template-tidy.ts';

const aiState = vitest.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vitest.mock('../src/lib/api-base.ts', () => ({
  apiBase: () => 'http://localhost',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost/api/rpc',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'acme',
    takeOrgLeftNotice: () => null,
  };
});

const signApiMock = vitest.hoisted(() => ({
  listTemplates: vitest.fn(),
  getTemplate: vitest.fn(),
  getAnalyticsSummary: vitest.fn(),
  archiveTemplate: vitest.fn(),
  suggestTemplateFields: vitest.fn(),
  createTemplate: vitest.fn(),
  setTemplateFields: vitest.fn(),
}));

vitest.mock('../src/lib/sign-api.ts', () => ({ signApi: signApiMock }));

vitest.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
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
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

const { SignTemplateTidyPanel, SignTemplateTidyView, rolesWithoutSignatureField } = await import(
  '../src/components/sign/sign-template-tidy-panel.tsx'
);

const DASH_RE = /[\u2013\u2014]/;
const NOW = new Date('2026-12-01T00:00:00.000Z');
const OLD = '2026-01-05T00:00:00.000Z';
const RECENT = '2026-11-20T00:00:00.000Z';

function id(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function tpl(n: number, title: string, createdAt = OLD, status: TidyTemplateInput['status'] = 'active'): TidyTemplateInput {
  return { id: id(n), title, status, createdAt };
}

type TemplateRow = SignAnalyticsSummaryResult['byTemplate'][number];

// By default every sent contract is finished: the signed share follows the rate, the rest declined (#8552).
function usageRow(
  n: number | null,
  sentCount: number,
  completionRatePct: string | null,
  counts?: { completed: number; declined: number; expired: number },
): TemplateRow {
  const completed = counts?.completed ?? Math.round((sentCount * Number(completionRatePct ?? '0')) / 100);
  const declined = counts?.declined ?? sentCount - completed;
  const expired = counts?.expired ?? 0;
  return {
    templateId: n === null ? null : id(n),
    kind: n === null ? 'standalone' : 'template',
    templateTitle: n === null ? null : `T${n}`,
    sentCount,
    completedCount: completed,
    declinedCount: declined,
    expiredCount: expired,
    inProgressCount: sentCount - completed - declined - expired,
    completionRatePct,
  } as unknown as TemplateRow;
}

function summary(rows: TemplateRow[], truncated = false, scannedCount = rows.length) {
  return { byTemplate: rows, truncated, scannedCount };
}

function render(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  aiState.status = 'ready';
  vitest.clearAllMocks();
});

describe('Slice 80 title folding and near duplicates', () => {
  it('folds Vietnamese marks, đ and case', () => {
    expect(foldTidyTitle('Hợp đồng Đại lý')).toBe('hop dong dai ly');
    expect(foldTidyTitle('  HĐ  thuê-nhà (2026) ')).toBe('hd thue nha 2026');
  });

  it('drops generic words, numbers and the phrase "bản sao", but keeps "bán"', () => {
    expect(tidyTitleTokens('Hợp đồng đại lý 2026 (bản sao)')).toEqual(['dai', 'ly']);
    expect(tidyTitleTokens('Mẫu hợp đồng mua bán hàng hóa')).toEqual(['ban', 'hang', 'hoa', 'mua']);
  });

  it('matches titles that differ only by marks, year or a copy suffix', () => {
    expect(isNearDuplicateTitle('Hợp đồng Đại lý', 'hop dong dai ly')).toBe(true);
    expect(isNearDuplicateTitle('Hợp đồng đại lý 2025', 'Hợp đồng đại lý 2026')).toBe(true);
    expect(isNearDuplicateTitle('Hợp đồng đại lý (bản sao)', 'Hợp đồng đại lý')).toBe(true);
    expect(isNearDuplicateTitle('Mẫu HĐ mua bán hàng hóa', 'Hợp đồng mua bán hàng hoá')).toBe(true);
  });

  it('matches a longer title that contains three or more of the shorter one tokens', () => {
    expect(isNearDuplicateTitle('Dịch vụ kế toán', 'Dịch vụ kế toán thuế trọn gói hàng tháng')).toBe(true);
  });

  it('keeps different contract kinds apart', () => {
    expect(isNearDuplicateTitle('Hợp đồng thuê nhà', 'Hợp đồng thuê xe')).toBe(false);
    expect(isNearDuplicateTitle('Hợp đồng mua bán', 'Hợp đồng mua')).toBe(false);
    expect(isNearDuplicateTitle('Hợp đồng', 'Mẫu hợp đồng')).toBe(false);
    expect(isNearDuplicateTitle('', '')).toBe(false);
  });

  it('compares at most the cap and says so', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ id: id(i + 1), title: 'Hợp đồng đại lý' }));
    const capped = findNearDuplicateTitles(many, 3);
    expect(capped.truncated).toBe(true);
    expect(capped.matches.get(id(1))?.map((ref) => ref.id)).toEqual([id(2), id(3)]);
    expect(capped.matches.has(id(4))).toBe(false);
    const full = findNearDuplicateTitles(many);
    expect(full.truncated).toBe(false);
    expect(TIDY_COMPARE_CAP).toBe(300);
  });
});

describe('Slice 80 usage flags', () => {
  it('reads template rows only, skipping standalone envelopes', () => {
    const map = tidyUsageByTemplate(summary([usageRow(1, 4, '75.0'), usageRow(null, 9, '10.0')]));
    expect([...map.keys()]).toEqual([id(1)]);
    expect(map.get(id(1))).toEqual({ sentCount: 4, completionRatePct: '75.0', completedCount: 3, closedCount: 4 });
  });

  it('flags unused only when nothing was sent and the template is older than the window', () => {
    expect(isTidyUnused({ createdAt: OLD }, undefined, 90, NOW)).toBe(true);
    expect(
      isTidyUnused({ createdAt: OLD }, { sentCount: 1, completionRatePct: '0', completedCount: 0, closedCount: 1 }, 90, NOW),
    ).toBe(false);
    expect(isTidyUnused({ createdAt: RECENT }, undefined, 90, NOW)).toBe(false);
    expect(isTidyUnused({ createdAt: 'not a date' }, undefined, 90, NOW)).toBe(false);
    // Created 200 days ago: unused in 90 days, but not in 365.
    expect(isTidyUnused({ createdAt: '2026-05-15T00:00:00.000Z' }, undefined, 365, NOW)).toBe(false);
  });

  it('flags low completion under 50% of at least 3 finished contracts, by decimal compare', () => {
    const usage = (sentCount: number, completedCount: number, closedCount: number) => ({
      sentCount,
      completionRatePct: null,
      completedCount,
      closedCount,
    });
    expect(isTidyLowCompletion(usage(3, 1, 3))).toBe(true);
    expect(isTidyLowCompletion(usage(4, 2, 4))).toBe(false);
    expect(isTidyLowCompletion(usage(2, 0, 2))).toBe(false);
    expect(isTidyLowCompletion(usage(5, 0, 0))).toBe(false);
    expect(isTidyLowCompletion(usage(5, 4, 3))).toBe(false);
    expect(isTidyLowCompletion(undefined)).toBe(false);
  });
});

describe('Slice 80 role with no signature field (Slice 74 per-role check)', () => {
  const roles = [
    { id: 'r-a', signerRole: 'signer', roleLabel: 'Bên A' },
    { id: 'r-b', signerRole: 'signer', roleLabel: 'Bên B' },
    { id: 'r-ap', signerRole: 'approver', roleLabel: 'Người duyệt' },
    { id: 'r-cc', signerRole: 'cc', roleLabel: 'Kế toán' },
  ];

  it('flags a signer with no signature or stamp, even when another role has one', () => {
    const fields = [{ templateRoleId: 'r-a', fieldType: 'signature', fieldKey: 'chu_ky', label: 'Chữ ký' }];
    expect(rolesWithoutSignatureField({ roles, fields })).toEqual(['Bên B']);
  });

  it('counts a stamp as signing and exempts approvers and CC copies', () => {
    const fields = [
      { templateRoleId: 'r-a', fieldType: 'signature', fieldKey: 'chu_ky_a', label: 'Chữ ký' },
      { templateRoleId: 'r-b', fieldType: 'stamp', fieldKey: 'con_dau_b', label: 'Con dấu' },
    ];
    expect(rolesWithoutSignatureField({ roles, fields })).toEqual([]);
  });

  it('ignores a text field labelled like a signature', () => {
    const fields = [
      { templateRoleId: 'r-a', fieldType: 'signature', fieldKey: 'sig_a', label: 'Chữ ký' },
      { templateRoleId: 'r-b', fieldType: 'text', fieldKey: 'signature', label: 'Chữ ký' },
    ];
    expect(rolesWithoutSignatureField({ roles, fields })).toEqual(['Bên B']);
  });

  it('falls back to the role id when the label is blank', () => {
    expect(rolesWithoutSignatureField({ roles: [{ id: 'r-x', signerRole: 'signer', roleLabel: '  ' }], fields: [] })).toEqual([
      'r-x',
    ]);
  });
});

describe('Slice 80 report', () => {
  const templates = [
    tpl(1, 'Hợp đồng đại lý'),
    tpl(2, 'Hop dong dai ly (ban sao)'),
    tpl(3, 'Hợp đồng thuê nhà', RECENT),
    tpl(4, 'Hợp đồng dịch vụ', OLD, 'draft'),
    tpl(5, 'Hợp đồng lưu trữ', OLD, 'archived'),
  ];
  const analytics = {
    summary: summary([usageRow(1, 6, '33.3'), usageRow(2, 0, null), usageRow(4, 2, '100.0')]),
    windowDays: 90,
  };
  const roles = new Map([[id(3), ['Bên thuê']]]);

  it('combines every flag, skips archived and clean templates, and sorts by flag count', () => {
    const report = buildTidyReport({ templates, analytics, rolesWithoutSignature: roles, now: NOW });
    expect(report.rows.map((row) => row.id)).toEqual([id(1), id(2), id(3)]);
    expect(report.rows[0]!.flags).toEqual(['lowCompletion', 'nearDuplicate']);
    expect(report.rows[1]!.flags).toEqual(['unused', 'nearDuplicate']);
    expect(report.rows[2]!.flags).toEqual(['roleNoSignature']);
    expect(report.rows[0]!.usage).toEqual({ sentCount: 6, completionRatePct: '33.3', completedCount: 2, closedCount: 6 });
    expect(report.rows[0]!.nearDuplicates.map((ref) => ref.id)).toEqual([id(2)]);
    expect(report.compareTruncated).toBe(false);
  });

  it('is the same on every run, whatever the input order', () => {
    const a = buildTidyReport({ templates, analytics, rolesWithoutSignature: roles, now: NOW });
    const b = buildTidyReport({ templates: [...templates].reverse(), analytics, rolesWithoutSignature: roles, now: NOW });
    expect(b.rows.map((row) => [row.id, row.flags])).toEqual(a.rows.map((row) => [row.id, row.flags]));
  });

  it('without analytics keeps the title and role flags and shows no usage', () => {
    const report = buildTidyReport({ templates, analytics: null, rolesWithoutSignature: roles, now: NOW });
    expect(report.rows.map((row) => [row.id, row.flags])).toEqual([
      [id(1), ['nearDuplicate']],
      [id(2), ['nearDuplicate']],
      [id(3), ['roleNoSignature']],
    ]);
    expect(report.rows.every((row) => row.usage === null)).toBe(true);
  });

  it('skips the unused flag when the analytics scan was cut', () => {
    const cut = { summary: summary(analytics.summary.byTemplate, true, 2000), windowDays: 90 };
    const report = buildTidyReport({ templates, analytics: cut, rolesWithoutSignature: new Map(), now: NOW });
    expect(report.unusedSkipped).toBe(true);
    expect(report.rows.some((row) => row.flags.includes('unused'))).toBe(false);
    expect(report.rows.find((row) => row.id === id(1))?.flags).toContain('lowCompletion');
  });

  it('says when the title compare was cut', () => {
    const report = buildTidyReport({ templates, analytics: null, rolesWithoutSignature: new Map(), now: NOW, compareCap: 2 });
    expect(report.compareTruncated).toBe(true);
  });
});

describe('Slice 80 helpers', () => {
  it('recognizes a permission error', () => {
    expect(isTidyForbiddenError({ status: 403 })).toBe(true);
    expect(isTidyForbiddenError({ code: 'FORBIDDEN' })).toBe(true);
    expect(isTidyForbiddenError({ data: { code: 'SIGN_FORBIDDEN' } })).toBe(true);
    expect(isTidyForbiddenError(new Error('network'))).toBe(false);
    expect(isTidyForbiddenError(null)).toBe(false);
  });

  it('runs tasks with bounded concurrency and keeps the order', async () => {
    let active = 0;
    let peak = 0;
    const results = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5 * (6 - n)));
      active -= 1;
      if (n === 3) throw new Error('boom');
      return n * 10;
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value : 'x'))).toEqual([10, 20, 'x', 40, 50]);
  });
});

const baseTemplates = [tpl(1, 'Hợp đồng đại lý'), tpl(2, 'Hợp đồng đại lý 2026'), tpl(3, 'Hợp đồng thuê nhà', RECENT)];
const baseRoles = { status: 'ready' as const, gaps: new Map([[id(3), ['Bên thuê']]]), truncated: false, failedCount: 0 };

function view(overrides: Partial<Parameters<typeof SignTemplateTidyView>[0]> = {}) {
  return (
    <SignTemplateTidyView
      windowDays={90}
      onWindowChange={() => {}}
      templates={baseTemplates}
      listTruncated={false}
      analytics={{ status: 'ready', summary: summary([usageRow(1, 4, '25.0'), usageRow(2, 1, '100.0')]) }}
      roleCheck={baseRoles}
      now={NOW}
      canWrite
      keptIds={new Set()}
      archivingId={null}
      results={{}}
      vyChecks={{}}
      onKeep={() => {}}
      onArchive={() => {}}
      onOpenTemplate={() => {}}
      onVyCheck={() => {}}
      {...overrides}
    />
  );
}

describe('Slice 80 panel rendering', () => {
  it('shows the flags, usage and per-row actions for a writer', () => {
    const html = render(view());
    expect(html).toContain('data-testid="sign-template-tidy-flag-lowCompletion"');
    expect(html).toContain('data-testid="sign-template-tidy-flag-nearDuplicate"');
    expect(html).toContain('data-testid="sign-template-tidy-flag-roleNoSignature"');
    expect(html).toContain('data-testid="sign-template-tidy-usage"');
    expect(html).toContain('25.0%');
    expect(html).toContain('Bên thuê');
    expect(html).toContain(`data-testid="sign-template-tidy-archive-${id(1)}"`);
    expect(html).toContain(`data-testid="sign-template-tidy-keep-${id(1)}"`);
    expect(html).toContain('Số liệu chỉ tính các hợp đồng bạn xem được.');
    expect(html).not.toMatch(DASH_RE);
  });

  it('hides usage but keeps title and role flags when analytics is forbidden', () => {
    const html = render(view({ analytics: { status: 'forbidden' } }));
    expect(html).toContain('data-testid="sign-template-tidy-analytics-forbidden"');
    expect(html).not.toContain('data-testid="sign-template-tidy-usage"');
    expect(html).not.toContain('data-testid="sign-template-tidy-flag-lowCompletion"');
    expect(html).toContain('data-testid="sign-template-tidy-flag-nearDuplicate"');
    expect(html).toContain('data-testid="sign-template-tidy-flag-roleNoSignature"');
  });

  it('says when analytics was cut and when lists or checks were bounded', () => {
    const html = render(
      view({
        analytics: { status: 'ready', summary: summary([usageRow(1, 4, '25.0')], true, 2000) },
        listTruncated: true,
        roleCheck: { ...baseRoles, truncated: true, failedCount: 2 },
      }),
      'en',
    );
    expect(html).toContain('data-testid="sign-template-tidy-analytics-truncated"');
    expect(html).toContain('2000');
    expect(html).toContain('data-testid="sign-template-tidy-list-truncated"');
    expect(html).toContain('data-testid="sign-template-tidy-roles-truncated"');
    expect(html).toContain('Could not check the signature fields of 2 templates.');
    expect(html).not.toContain('data-testid="sign-template-tidy-flag-unused"');
  });

  it('gives a viewer no keep or archive buttons', () => {
    const html = render(view({ canWrite: false }));
    expect(html).toContain('data-testid="sign-template-tidy-viewer"');
    expect(html).not.toContain('sign-template-tidy-archive-');
    expect(html).not.toContain('sign-template-tidy-keep-');
    expect(html).toContain('data-testid="sign-template-tidy-flag-nearDuplicate"');
  });

  it('offers Vy check on a kept template and says the rule-based set runs when AI is off', () => {
    aiState.status = 'off';
    const html = render(view({ keptIds: new Set([id(1)]) }));
    expect(html).toContain(`data-testid="sign-template-tidy-kept-${id(1)}"`);
    expect(html).toContain(`data-testid="sign-template-tidy-vy-${id(1)}"`);
    expect(html).toContain('data-testid="sign-template-tidy-ai-off"');
    expect(html).not.toContain(`data-testid="sign-template-tidy-archive-${id(1)}"`);
  });

  it('lists the fields Vy found missing without adding any', () => {
    const missing = [
      {
        fieldKey: 'ngay_ky',
        fieldType: 'date' as const,
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.1,
        wNorm: 0.2,
        hNorm: 0.05,
        label: 'Ngày ký',
        required: true,
        confidence: 0.9,
        proposedByAi: true,
      },
    ];
    const html = render(
      view({ keptIds: new Set([id(1)]), vyChecks: { [id(1)]: { phase: 'ready', source: 'ai', missing } } }),
    );
    expect(html).toContain(`data-testid="sign-template-tidy-vy-missing-${id(1)}"`);
    expect(html).toContain('Ngày ký');
    expect(html).toContain('Vy gợi ý, chờ bạn duyệt');
  });

  it('shows archive results per template and drops archived rows', () => {
    const html = render(
      view({
        results: {
          [id(1)]: { kind: 'archived', title: 'Hợp đồng đại lý' },
          [id(3)]: { kind: 'failed', title: 'Hợp đồng thuê nhà', error: new Error('Mạng lỗi') },
        },
      }),
    );
    expect(html).toContain(`data-testid="sign-template-tidy-archived-${id(1)}"`);
    expect(html).not.toContain(`data-testid="sign-template-tidy-row-${id(1)}"`);
    expect(html).toContain(`data-testid="sign-template-tidy-row-${id(3)}"`);
    expect(html).toContain('Mạng lỗi');
  });

  it('keeps a polite status line that reads out the last archive result', () => {
    const empty = render(view());
    expect(empty).toMatch(/<p role="status" aria-live="polite" aria-atomic="true"[^>]*data-testid="sign-template-tidy-announce"><\/p>/);
    const html = render(
      view({
        results: { [id(1)]: { kind: 'archived', title: 'Hợp đồng đại lý' } },
        lastResultId: id(1),
      }),
    );
    expect(html).toMatch(
      /<p role="status" aria-live="polite" aria-atomic="true"[^>]*data-testid="sign-template-tidy-announce">Đã lưu trữ mẫu (&quot;|")Hợp đồng đại lý(&quot;|")\.<\/p>/,
    );
    // Focus targets after Keep and Archive: row headings and the summary line take programmatic focus.
    expect(html).toMatch(/<h3[^>]*tabindex="-1"[^>]*data-tidy-row-heading=/);
    expect(html).toMatch(/tabindex="-1"[^>]*data-tidy-focus-fallback=""/);
  });

  it('gives a kept row a focusable hint for the focus that leaves the Keep button', () => {
    const html = render(view({ keptIds: new Set([id(1)]) }));
    expect(html).toContain(`data-tidy-kept-focus="${id(1)}"`);
  });

  it('says the library is tidy when nothing is flagged', () => {
    const html = render(view({ templates: [tpl(9, 'Hợp đồng thuê xe', RECENT)], roleCheck: { ...baseRoles, gaps: new Map() } }));
    expect(html).toContain('data-testid="sign-template-tidy-none"');
  });

  it('reads nothing until the person opens the panel', () => {
    const html = render(<SignTemplateTidyPanel orgSlug="acme" canWrite onOpenTemplate={() => {}} />);
    expect(html).toContain('data-testid="sign-template-tidy-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-testid="sign-template-tidy-body"');
    expect(signApiMock.listTemplates).not.toHaveBeenCalled();
    expect(signApiMock.getAnalyticsSummary).not.toHaveBeenCalled();
  });
});

describe('Slice 80 catalog', () => {
  it('has the same keys in vi and en, right after sign.numbering, with no long dashes', () => {
    const viBlock = viCatalog.sign.templateTidy as Record<string, string>;
    const enBlock = en.sign.templateTidy as Record<string, string>;
    expect(Object.keys(enBlock).sort()).toEqual(Object.keys(viBlock).sort());
    for (const text of [...Object.values(viBlock), ...Object.values(enBlock)]) {
      expect(text).not.toMatch(DASH_RE);
    }
    const viKeys = Object.keys(viCatalog.sign);
    expect(viKeys.indexOf('templateTidy')).toBe(viKeys.indexOf('numbering') + 1);
    const enKeys = Object.keys(en.sign);
    expect(enKeys.indexOf('templateTidy')).toBe(enKeys.indexOf('numbering') + 1);
  });
});
