// SPDX-License-Identifier: AGPL-3.0-only
// Regression coverage for #13506:
// 1. PageHeader collapses static subtitles into (i) InfoPopover (preferring explicit info when both are passed)
//    and renders inlineSubtitle only for genuine dynamic per-record / live status metadata.
// 2. Vy chat composer disclaimer fits cleanly on one line in VI and EN without repeating "Chứng từ chờ duyệt".
// 3. AiMeter distinguishes unhired domain AI coworkers (Ly/Dy/Uy with link to /$slug/agents) from server AI off.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiMeter as AiMeterData } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import type { CoworkerListResponse } from '../src/lib/coworker-chat.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
  apiUrl: (path: string) => `https://app.ludy.vn${path}`,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input === undefined ? path : [...path, opts.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    takeOrgLeftNotice: () => null,
  };
});

// InfoPopover portals to body which renderToStaticMarkup omits: render its children in place to assert exact content.
vi.mock('@ludy/ui/components/info-popover', () => ({
  InfoPopover: (p: { label: string; children: ReactNode }) => (
    <span data-slot="info-popover-trigger" aria-label={p.label}>
      <span data-testid="popover-body">{p.children}</span>
    </span>
  ),
}));

const { PageHeader } = await import('../src/components/ui.tsx');
const { AiMeter, resolveAiMeterDisplayState } = await import('../src/components/ai-meter.tsx');

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const METER_ON_OK: AiMeterData = { aiOn: true, percent: 35, state: 'ok', scope: 'org', resetAt: '2027-01-01T00:00:00Z' };
const METER_ON_NONE: AiMeterData = { aiOn: true, percent: null, state: 'none', scope: null, resetAt: '2027-01-01T00:00:00Z' };
const METER_OFF: AiMeterData = { aiOn: false, percent: null, state: 'none', scope: null, resetAt: '2027-01-01T00:00:00Z' };

function renderMeter(locale: 'vi' | 'en', module?: string): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <AiMeter {...(module ? { module } : {})} slug="acme" />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('PageHeader (i) collapse & deduplication (#13506)', () => {
  it('collapses static subtitle-only headers into (i) InfoPopover with zero visible <p> paragraph', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <PageHeader title="Bài đăng" subtitle="Soạn một lần, chỉnh theo từng kênh, duyệt rồi đăng đúng giờ." />
      </IntlProvider>,
    );
    expect(html).toContain('data-slot="info-popover-trigger"');
    expect(html).toContain('aria-label="Thông tin về Bài đăng"');
    expect(html).toContain('data-testid="popover-body">Soạn một lần, chỉnh theo từng kênh, duyệt rồi đăng đúng giờ.<');
    expect(html).not.toContain('<p');

    const enHtml = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')}>
        <PageHeader title="Posts" subtitle="Draft once and schedule per channel." inlineSubtitle="   " />
      </IntlProvider>,
    );
    expect(enHtml).toContain('aria-label="About Posts"');
    expect(enHtml).not.toContain('<p');
  });

  it('prefers explicit info over static subtitle when both are passed and renders no duplicate <p>', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <PageHeader
          title="Tờ khai thuế GTGT"
          subtitle="Bảng kê hóa đơn ngắn."
          info="Giải thích đầy đủ trong (i)."
          infoLabel="Thông tin tờ khai"
        />
      </IntlProvider>,
    );
    expect(html).toContain('aria-label="Thông tin tờ khai"');
    expect(html).toContain('Giải thích đầy đủ trong (i).');
    expect(html).not.toContain('Bảng kê hóa đơn ngắn.');
    expect(html).not.toContain('<p');
  });

  it('renders dynamic inlineSubtitle visibly below h1 while keeping optional info in (i)', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <PageHeader
          title="Cài đặt chung"
          inlineSubtitle="Công ty TNHH Mẫu"
          subtitle="Giải thích tĩnh vào (i)"
        />
      </IntlProvider>,
    );
    expect(html).toContain('<p class="mt-1 max-w-2xl text-sm text-muted-foreground">Công ty TNHH Mẫu</p>');
    expect(html).toContain('Giải thích tĩnh vào (i)');
  });
});

describe('Vy chat composer single-line disclaimer (#13506)', () => {
  it('uses concise single-line copy in VI and EN without repeating approval queue wording', () => {
    expect(viMessages.coworkerChat.disclaimer).toBe('AI chỉ tham khảo; chi tiền, gửi tin và ký số đều cần duyệt.');
    expect(viMessages.coworkerChat.openApprovalInbox).toBe('Chờ duyệt →');
    expect(viMessages.coworkerChat.disclaimer).not.toContain('Chứng từ chờ duyệt');

    expect(en.coworkerChat.disclaimer).toBe('AI is for reference only; money, messages, and signatures require approval.');
    expect(en.coworkerChat.openApprovalInbox).toBe('Approvals →');
  });
});

describe('AiMeter unhired coworker vs server AI off (#13506)', () => {
  beforeEach(() => {
    state.qc.clear();
    setCurrentOrg('acme');
    state.qc.setQueryData(['me', 'get'], {
      orgs: [{ orgId: ORG_ID, slug: 'acme', name: 'Acme', role: 'owner' }],
    });
  });

  it('shows unhired domain coworker notice with hire link when coworker gateway is on and Ly is not hired (even when aiOn is false)', () => {
    const coworkers: CoworkerListResponse = { enabled: true, coworkers: [] };
    for (const meter of [METER_ON_NONE, METER_OFF]) {
      state.qc.setQueryData(['ai', 'meter', { module: 'finance' }], meter);
      state.qc.setQueryData(['coworker-chat', 'coworkers', ORG_ID], coworkers);

      const viHtml = renderMeter('vi', 'finance');
      expect(viHtml).toContain('data-state="unhired"');
      expect(viHtml).toContain('data-coworker="finance"');
      expect(viHtml).toContain('Chưa thuê đồng nghiệp AI tài chính Ly.');
      expect(viHtml).toContain('Thuê Ly →');
      expect(viHtml).toContain('href="/acme/agents"');
      expect(viHtml).not.toContain('người quản trị máy chủ');

      const enHtml = renderMeter('en', 'finance');
      expect(enHtml).toContain('AI finance coworker Ly is not hired yet.');
      expect(enHtml).toContain('Hire Ly →');
      expect(enHtml).toContain('href="/acme/agents"');
      expect(enHtml).not.toContain('server administrator');
    }
  });

  it('names the right domain coworker for social (Uy), crm (Dy), and hr (Ly) when unhired', () => {
    const coworkers: CoworkerListResponse = { enabled: true, coworkers: [] };
    state.qc.setQueryData(['coworker-chat', 'coworkers', ORG_ID], coworkers);

    for (const [module, expectedVi, expectedLink] of [
      ['social', 'Chưa thuê đồng nghiệp AI tiếp thị Uy.', 'Thuê Uy →'],
      ['crm', 'Chưa thuê đồng nghiệp AI bán hàng Dy.', 'Thuê Dy →'],
      ['hr', 'Chưa thuê đồng nghiệp AI nhân sự Ly.', 'Thuê Ly →'],
    ] as const) {
      state.qc.setQueryData(['ai', 'meter', { module }], METER_ON_NONE);
      const html = renderMeter('vi', module);
      expect(html, module).toContain('data-state="unhired"');
      expect(html, module).toContain(expectedVi);
      expect(html, module).toContain(expectedLink);
    }
  });

  it('renders budget progress normally once Ly is active and aiOn is true', () => {
    state.qc.setQueryData(['ai', 'meter', { module: 'finance' }], METER_ON_OK);
    state.qc.setQueryData(['coworker-chat', 'coworkers', ORG_ID], {
      enabled: true,
      coworkers: [
        {
          id: 'ent-1',
          coworkerKey: 'finance',
          status: 'active',
          externalAgentId: 'ext-ly',
          externalGrantId: 'grant-1',
          updatedAt: '2026-12-28T00:00:00Z',
          updatedBy: null,
        },
      ],
    } satisfies CoworkerListResponse);

    const html = renderMeter('vi', 'finance');
    expect(html).toContain('data-state="ok"');
    expect(html).toContain('role="progressbar"');
    expect(html).not.toContain('Chưa thuê');
  });

  it('shows concise jargon-free AI-off copy when self-hosted gateway is disabled and server AI is off', () => {
    state.qc.setQueryData(['ai', 'meter', { module: 'finance' }], METER_OFF);
    state.qc.setQueryData(['coworker-chat', 'coworkers', ORG_ID], {
      enabled: false,
      coworkers: [],
    } satisfies CoworkerListResponse);

    const viHtml = renderMeter('vi', 'finance');
    expect(viHtml).toContain('data-state="off"');
    expect(viHtml).toContain('AI đang tắt trên hệ thống; sổ sách và duyệt chứng từ vẫn chạy bình thường.');
    expect(viHtml).not.toContain('người quản trị máy chủ');

    const enHtml = renderMeter('en', 'finance');
    expect(enHtml).toContain('AI is off on this system; books and approvals keep working normally.');
    expect(enHtml).not.toContain('server administrator');
  });

  it('never falsely shows unhired notice on self-hosted instances with direct AI enabled', () => {
    expect(
      resolveAiMeterDisplayState({
        meter: METER_ON_OK,
        module: 'finance',
        coworkers: { enabled: false, coworkers: [] },
      }),
    ).toEqual({
      kind: 'budget',
      state: 'ok',
      percent: 35,
      resetAt: METER_ON_OK.resetAt,
    });
  });

  it('stays hidden while coworkers query is pending for a domain module to avoid flashing off state', () => {
    expect(
      resolveAiMeterDisplayState({
        meter: METER_OFF,
        module: 'finance',
        coworkers: undefined,
        coworkersPending: true,
      }),
    ).toEqual({ kind: 'hidden' });

    // Also stays hidden in rendered AiMeter while me.get is still pending (no premature off flash).
    state.qc.clear();
    state.qc.setQueryData(['ai', 'meter', { module: 'finance' }], METER_OFF);
    expect(renderMeter('vi', 'finance')).toBe('');
  });

  it('hides the hire action link for non-manager roles while keeping the unhired status clear', () => {
    state.qc.setQueryData(['me', 'get'], {
      orgs: [{ orgId: ORG_ID, slug: 'acme', name: 'Acme', role: 'member' }],
    });
    state.qc.setQueryData(['ai', 'meter', { module: 'finance' }], METER_ON_NONE);
    state.qc.setQueryData(['coworker-chat', 'coworkers', ORG_ID], {
      enabled: true,
      coworkers: [],
    } satisfies CoworkerListResponse);

    const html = renderMeter('vi', 'finance');
    expect(html).toContain('data-state="unhired"');
    expect(html).toContain('Chưa thuê đồng nghiệp AI tài chính Ly.');
    expect(html).not.toContain('data-testid="ai-meter-hire-link"');
    expect(html).not.toContain('Thuê Ly →');
  });
});
