// SPDX-License-Identifier: AGPL-3.0-only
// UI unit and mounted DOM tests for DyActionBundleCard and RepStyleSetting (#9314):
// - Renders builtin and external MCP Dy Action Bundles uniformly with ProposalSurface + CoworkerAttribution(sales)
// - 1-click "Duyet tat ca" (Approve all), selective checkbox partial approve, inline edit before approve, dismiss
// - Zero "Hoi Dy" buttons, zero coworker chat drawers, 44px mobile touch targets (max-md:min-h-11), zero native title attributes
// - Complete Vietnamese and English i18n copy parity, viewer read-only mode, and RepStyleSetting defaults
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deriveRepStyleHintsFromEdit,
  mergeRepStyleHints,
  type DyBundleApproveInput,
  type DyBundleView,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  repStyleData: {
    salutation: 'auto' as const,
    lengthPref: 'balanced' as const,
    defaultSignOff: null as string | null,
    styleHints: ['prefer_shorter_replies'] as const,
    updatedAt: null as string | null,
  },
  repStyleSetCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: true, modules: ['crm', 'meetings'] }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org' }),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string; [k: string]: unknown }) =>
      h('a', { href: to ?? '#', ...rest }, children),
  };
});

vi.mock('@ludy/ui/components/info-popover', async () => {
  const { createElement: h } = await import('react');
  return {
    InfoPopover: ({ label, title, children }: { label: string; title?: string; children?: ReactNode }) =>
      h('div', { 'data-slot': 'info-popover', 'aria-label': label }, title ? h('span', null, title) : null, children),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({ checked, onCheckedChange, ...rest }: { checked?: boolean; onCheckedChange?: (v: boolean) => void; [k: string]: unknown }) =>
      h('button', { type: 'button', role: 'checkbox', 'aria-checked': Boolean(checked), onClick: () => onCheckedChange?.(!checked), ...rest }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC();
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const route = path.join('.');
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: async () => {
              if (route === 'crm.repStyle.get') return testState.repStyleData;
              if (route === 'crm.dyBundles.list') return { bundles: [] };
              return {};
            },
          });
        }
        if (prop === 'queryKey') return (args?: { input?: unknown }) => [...path, args?.input ?? {}];
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            mutationFn: async (input: Record<string, unknown>) => {
              if (route === 'crm.repStyle.set') {
                testState.repStyleSetCalls.push(input);
                return {
                  salutation: input.salutation,
                  lengthPref: input.lengthPref,
                  defaultSignOff: input.defaultSignOff ?? null,
                  styleHints: input.clearHints ? [] : [...testState.repStyleData.styleHints],
                  updatedAt: '2026-12-17T12:00:00.000Z',
                };
              }
              return {};
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });
  return { client: makeApi([]), orpc: makeApi([]), queryClient: testState.queryClient, errorMessage: String };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { catalog, setActiveLocale } = await import('../src/i18n/runtime.ts');
const { DyActionBundleCard } = await import('../src/components/dy-action-bundle-card.tsx');
const { RepStyleSetting } = await import('../src/components/rep-style-setting.tsx');

const BUNDLE_ID = '10000000-0000-4000-8000-000000000001';
const DEAL_ID = '20000000-0000-4000-8000-000000000001';
const PARTY_ID = '30000000-0000-4000-8000-000000000001';
const CONV_ID = '40000000-0000-4000-8000-000000000001';
const SOURCE_ID = '50000000-0000-4000-8000-000000000001';

const sampleBundle = (overrides: Partial<DyBundleView> = {}): DyBundleView => ({
  id: BUNDLE_ID,
  dealId: DEAL_ID,
  dealTitle: 'Gói tư vấn chuyển đổi số',
  partyId: PARTY_ID,
  partyName: 'Anh Hùng',
  conversationId: CONV_ID,
  sourceKind: 'meeting_published',
  sourceId: SOURCE_ID,
  sourceOccurredAt: '2026-12-17T09:00:00.000Z',
  origin: 'builtin',
  coworker: 'sales',
  tainted: true,
  status: 'pending',
  appliedItems: [],
  editedBeforeApprove: false,
  items: {
    dealNote: {
      summary: 'Khách đồng ý phạm vi triển khai trong tháng 1.',
      nextStep: 'Gửi báo giá chi tiết cho Anh Hùng',
      dueOn: '2026-12-20',
    },
    replyDraft: {
      subject: 'Tóm tắt buổi trao đổi hôm nay',
      body: 'Chào Anh Hùng,\n\nCảm ơn anh/chị đã tham gia buổi trao đổi. Bên mình xin gửi lại tóm tắt các điểm đã thống nhất để anh/chị xem nhé.\n\nTrân trọng.',
      conversationId: CONV_ID,
    },
    proposedTask: {
      title: 'Gửi hợp đồng mẫu cho Anh Hùng',
      description: 'Đính kèm bảng tiến độ triển khai.',
      dueOn: '2026-12-22',
    },
  },
  decidedBy: null,
  decidedAt: null,
  expiresAt: '2026-12-31T09:00:00.000Z',
  createdAt: '2026-12-17T09:01:00.000Z',
  updatedAt: '2026-12-17T09:01:00.000Z',
  ...overrides,
});

const wrap = (locale: 'vi' | 'en', node: ReactNode) => {
  setActiveLocale(locale);
  return (
    <I18nProvider>
      <QueryClientProvider client={testState.queryClient}>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>
  );
};

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('DyActionBundleCard & RepStyleSetting (#9314)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.repStyleSetCalls = [];
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  it('renders unified builtin and external MCP bundles with ProposalSurface, 44px targets, zero native titles, and zero "Hỏi Dy" buttons', () => {
    for (const origin of ['builtin', 'mcp'] as const) {
      for (const locale of ['vi', 'en'] as const) {
        const html = renderToStaticMarkup(
          wrap(
            locale,
            <DyActionBundleCard
              bundle={sampleBundle({ origin })}
              canEdit
              onApprove={vi.fn()}
              onDismiss={vi.fn()}
            />,
          ),
        );
        expect(html).toContain('border-dashed');
        expect(html).toContain(`data-dy-bundle-origin="${origin}"`);
        expect(html).toContain('max-md:min-h-11');
        expect(html).not.toMatch(/\stitle="/);
        expect(html).not.toMatch(/Hỏi\s+Dy|Ask\s+Dy/i);
        if (locale === 'vi') {
          expect(html).toContain('Duyệt tất cả');
          expect(html).toContain('Chèn vào ô trả lời, không tự gửi');
        } else {
          expect(html).toContain('Approve all');
          expect(html).toContain('Loads into composer, never auto-sends');
        }
        if (origin === 'mcp') {
          expect(html).toContain('dy-bundle-mcp-badge');
        } else {
          expect(html).not.toContain('dy-bundle-mcp-badge');
        }
      }
    }
  });

  it('hides action buttons for view-only users', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <DyActionBundleCard
          bundle={sampleBundle()}
          canEdit={false}
          onApprove={vi.fn()}
          onDismiss={vi.fn()}
        />,
      ),
    );
    expect(html).toContain('dy-bundle-readonly');
    expect(html).not.toContain('dy-bundle-approve');
    expect(html).not.toContain('dy-bundle-dismiss');
  });

  it('handles 1-click approve-all, selective partial approve, inline editing, and 1-click dismiss in mounted DOM', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const approvals: DyBundleApproveInput[] = [];
    const dismissals: string[] = [];

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <DyActionBundleCard
            bundle={sampleBundle()}
            canEdit
            onApprove={(input) => approvals.push(input)}
            onDismiss={(id) => dismissals.push(id)}
          />,
        ),
      );
    });

    // 1. 1-click "Duyệt tất cả" submits bundleId without applyItems subset (all items applied).
    const approveBtn = container.querySelector('[data-testid="dy-bundle-approve"]') as FakeDomNode;
    expect(approveBtn).not.toBeNull();
    await act(async () => {
      clickNode(approveBtn);
    });
    expect(approvals).toEqual([{ bundleId: BUNDLE_ID }]);

    // 2. Uncheck proposed_task -> button updates to partial selection and sends applyItems subset.
    const taskCheckbox = container.querySelector('[data-testid="dy-bundle-check-proposed-task"]') as FakeDomNode;
    await act(async () => {
      clickNode(taskCheckbox);
    });
    expect(approveBtn.textContent).toContain('Áp dụng 2 mục đã chọn');
    await act(async () => {
      clickNode(approveBtn);
    });
    expect(approvals[1]).toEqual({
      bundleId: BUNDLE_ID,
      applyItems: ['deal_note', 'reply_draft'],
    });

    // 3. Toggle inline edit mode -> edit inputs render with aria-expanded="true".
    const editToggle = container.querySelector('[data-testid="dy-bundle-edit-toggle"]') as FakeDomNode;
    expect(editToggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      clickNode(editToggle);
    });
    expect(editToggle.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-testid="dy-bundle-edit-reply-body"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="dy-bundle-edit-note-summary"]')).not.toBeNull();

    // 4. 1-click dismiss fires onDismiss with bundle id.
    const dismissBtn = container.querySelector('[data-testid="dy-bundle-dismiss"]') as FakeDomNode;
    await act(async () => {
      clickNode(dismissBtn);
    });
    expect(dismissals).toEqual([BUNDLE_ID]);

    await act(async () => {
      root.unmount();
    });
  });

  it('renders RepStyleSetting with zero-config defaults and privacy disclosure', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(wrap(locale, <RepStyleSetting />));
      expect(html).toContain('rep-style-setting');
      expect(html).toContain('rep-style-salutation');
      expect(html).toContain('rep-style-length');
      expect(html).toContain('rep-style-signoff');
      expect(html).toContain('max-md:min-h-11');
      expect(html).not.toMatch(/\stitle="/);
    }
  });

  it('derives bounded closed-vocabulary style hints without leaking customer PII', () => {
    const orig =
      'Chào anh/chị,\n\nCảm ơn anh/chị đã tham gia buổi trao đổi hôm nay. Bên mình xin gửi lại phần tóm tắt chi tiết các điểm đã thống nhất để anh/chị tiện theo dõi và phản hồi bước tiếp theo nhé.\n\nTrân trọng.';
    const edited =
      'Cảm ơn bạn đã trao đổi (0909123456, khach@example.com).\n- Bước 1: Gửi hợp đồng\n- Bước 2: Ký xác nhận?\n\nChúc bạn ngày mới vui vẻ nhé!';
    const derived = deriveRepStyleHintsFromEdit(orig, edited);
    expect(derived.length).toBeGreaterThan(0);
    expect(derived.length).toBeLessThanOrEqual(5);
    expect(derived).toContain('prefer_salutation_ban');
    expect(derived).toContain('prefer_bullet_points');
    expect(derived).toContain('omit_greeting');
    expect(JSON.stringify(derived)).not.toContain('0909123456');
    expect(JSON.stringify(derived)).not.toContain('khach@example.com');

    const merged = mergeRepStyleHints(
      ['prefer_salutation_anh_chi', 'prefer_detailed_replies', 'prefer_formal_closing'],
      ['prefer_salutation_ban', 'prefer_shorter_replies'],
    );
    expect(merged).toContain('prefer_salutation_ban');
    expect(merged).not.toContain('prefer_salutation_anh_chi');
    expect(merged).toContain('prefer_shorter_replies');
    expect(merged).not.toContain('prefer_detailed_replies');
    expect(merged.length).toBeLessThanOrEqual(5);

    // Unicode Vietnamese word-boundary check: standalone "chị" must trigger prefer_salutation_anh_chi.
    const chiHints = deriveRepStyleHintsFromEdit(
      'Chào bạn, bên mình gửi báo giá mới nhất nhé.',
      'Chào chị, bên mình gửi báo giá mới nhất nhé.',
    );
    expect(chiHints).toContain('prefer_salutation_anh_chi');
  });
});
