// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for turning a coworker on from the AI team screen (#7319): one row per chat coworker with its status, the two id
// fields, the grant id shown masked and never in full, the empty-keeps-saved rule, and the pure helpers.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { CoworkerEntitlementView } from '../src/lib/coworker-chat.ts';

const state = vi.hoisted(() => ({ qc: null as unknown as import('@tanstack/react-query').QueryClient }));
const ORG = '01900000-0000-7000-8000-0000000000a1';
const GRANT = 'grant-secret-1234567890';

vi.mock('@tanstack/react-router', () => ({ useParams: () => ({ slug: 'demo' }) }));
vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { client: node([]), orpc: node([]), queryClient: state.qc, errorMessage: (e: unknown) => String(e), takeOrgLeftNotice: () => null };
});

const { CoworkerEntitlements, entitlementState } = await import('../src/components/coworker-entitlements.tsx');
const { isValidExternalId, maskGrantId } = await import('../src/lib/coworker-chat.ts');

function ent(over: Partial<CoworkerEntitlementView> = {}): CoworkerEntitlementView {
  return { id: '01900000-0000-7000-8000-0000000000b1', coworkerKey: 'gm', status: 'active', externalAgentId: 'agent-vy-1', externalGrantId: GRANT, updatedAt: '2026-12-08T01:00:00.000Z', updatedBy: null, ...over };
}

function render(coworkers: CoworkerEntitlementView[], opts: { enabled?: boolean; provisioningEnabled?: boolean; locale?: 'vi' | 'en' } = {}): string {
  const locale = opts.locale ?? 'vi';
  state.qc.setQueryData(['me', 'get'], { orgs: [{ orgId: ORG, slug: 'demo', name: 'Demo', role: 'owner' }] });
  state.qc.setQueryData(['coworker-chat', 'coworkers', ORG], {
    enabled: opts.enabled ?? true,
    ...(opts.provisioningEnabled !== undefined ? { provisioningEnabled: opts.provisioningEnabled } : {}),
    coworkers,
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <CoworkerEntitlements />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('turning a coworker on from the AI team screen (#7319)', () => {
  beforeEach(() => state.qc.clear());

  it('says the list could not be read, with a retry, and offers no turn-on while it is unread', () => {
    // The list query is the component's own (not the mocked orpc one), so an errored query would be read again on mount: this client does not.
    state.qc.setDefaultOptions({ queries: { retryOnMount: false } });
    state.qc.setQueryData(['me', 'get'], { orgs: [{ orgId: ORG, slug: 'demo', name: 'Demo', role: 'owner' }] });
    state.qc.getQueryCache().build(state.qc, { queryKey: ['coworker-chat', 'coworkers', ORG] }).setState({ status: 'error', error: new Error('Không tải được'), fetchStatus: 'idle', data: undefined });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <CoworkerEntitlements />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="load-error"');
    expect(html).toContain('data-testid="load-error-retry"');
    expect(html).not.toContain('data-testid="coworker-entitlement-row"');
    state.qc.setDefaultOptions({});
  });

  it('shows one row per chat coworker (Vy, Ly, Dy, Uy, not Hy) with both fields, in both languages', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = render([], { locale });
      expect(html.match(/data-testid="coworker-entitlement-row"/g)).toHaveLength(4);
      for (const name of ['Vy', 'Ly', 'Dy', 'Uy']) expect(html).toContain(`>${name}<`);
      expect(html).not.toContain('>Hy<');
      expect(html.match(/data-testid="coworker-entitlement-agent"/g)).toHaveLength(4);
      expect(html.match(/data-testid="coworker-entitlement-grant"/g)).toHaveLength(4);
      expect(html).toContain((locale === 'vi' ? viMessages : en).agents.entitlements.title);
    }
  });

  it('names the status: off, preparing, active and paused', () => {
    const html = render([
      ent({ coworkerKey: 'gm' }),
      ent({ coworkerKey: 'finance', status: 'disabled', externalGrantId: null }),
      ent({ coworkerKey: 'sales', status: 'suspended' }),
    ]);
    for (const label of ['Đang hoạt động', 'Đang khởi tạo', 'Tạm dừng', 'Chưa bật']) expect(html).toContain(`>${label}<`);
    expect(html).toContain(viMessages.agents.entitlements.preparingHint);
    // Only the coworker that is on has the turn-off button; rendering it also runs the row's pending-state reads.
    expect(html.match(/data-testid="coworker-entitlement-off"/g)).toHaveLength(1);
  });

  it('shows 1-click self-serve enable/disable buttons and tucks manual UUID inputs inside a collapsed disclosure when provisioning is enabled (#7289)', () => {
    for (const locale of ['vi', 'en'] as const) {
      const msgs = (locale === 'vi' ? viMessages : en).agents.entitlements;
      const html = render(
        [
          ent({ coworkerKey: 'gm' }),
          ent({ coworkerKey: 'finance', status: 'active', externalAgentId: 'agent-ly-1', externalGrantId: null }),
        ],
        { locale, provisioningEnabled: true },
      );
      expect(html).toContain(msgs.hintSelfServe);
      expect(html).toContain(msgs.preparingSelfServeHint);
      // Vy (active) and Ly (preparing) show Turn off; Dy and Uy (off) show 1-click Enable.
      expect(html.match(/data-testid="coworker-entitlement-enable"/g)).toHaveLength(2);
      expect(html.match(/data-testid="coworker-entitlement-off"/g)).toHaveLength(2);
      expect(html).toContain(msgs.enable);
      expect(html).toContain(msgs.manualAdvanced);
      // All 4 rows tuck manual UUID inputs inside a closed <details> disclosure by default.
      expect(html.match(/data-testid="coworker-entitlement-manual"/g)).toHaveLength(4);
      expect(html).not.toContain('<details open');
    }
  });

  it('never shows a grant id in full: masked after saving, the field password type and empty', () => {
    const html = render([ent()]);
    expect(html).not.toContain(GRANT);
    expect(html).toContain('••••7890');
    expect(html).toContain('type="password"');
    expect(html).toContain(viMessages.agents.entitlements.grantNone);
  });

  it('shows the saved agent id in its field, and says when the system has no coworker gateway', () => {
    expect(render([ent()])).toContain('value="agent-vy-1"');
    expect(render([], { enabled: false })).toContain(viMessages.agents.entitlements.gatewayOff);
    expect(render([], { enabled: true })).not.toContain(viMessages.agents.entitlements.gatewayOff);
  });

  it('classifies the state and masks and validates ids', () => {
    expect(entitlementState(undefined)).toBe('off');
    expect(entitlementState(ent())).toBe('active');
    expect(entitlementState(ent({ status: 'disabled', externalGrantId: null }))).toBe('preparing');
    // Under self-serve provisioning, a disabled row awaiting background DELETE shows as off (never preparing), and an active row without agentId yet shows as preparing.
    expect(entitlementState(ent({ status: 'disabled', externalGrantId: null }), true)).toBe('off');
    expect(entitlementState(ent({ status: 'active', externalAgentId: null, externalGrantId: null }), true)).toBe('preparing');
    // Switched off with both ids kept is plainly off, not "not ready".
    expect(entitlementState(ent({ status: 'disabled' }))).toBe('off');
    expect(entitlementState(ent({ status: 'suspended' }))).toBe('suspended');
    expect(entitlementState(ent({ status: 'disabled', externalAgentId: null, externalGrantId: null }))).toBe('off');
    expect(maskGrantId(null)).toBeNull();
    expect(maskGrantId('short')).toBe('••••');
    expect(maskGrantId(GRANT)).toBe('••••7890');
    expect(isValidExternalId(' agent-1 ')).toBe(true);
    expect(isValidExternalId('   ')).toBe(false);
    expect(isValidExternalId('a'.repeat(129))).toBe(false);
    expect(isValidExternalId('bad\u0007id')).toBe(false);
  });

  it('is wired for owners and admins only and sends the saved grant id when the field is empty', () => {
    const page = readFileSync(new URL('../src/routes/agents.tsx', import.meta.url), 'utf8');
    expect(page).toContain('{perms.stop && <CoworkerEntitlements />}');
    const src = readFileSync(new URL('../src/components/coworker-entitlements.tsx', import.meta.url), 'utf8');
    expect(src).toContain("grantId.trim() !== '' ? grantId.trim() : (entitlement?.externalGrantId ?? '')");
    expect(src).toContain("status: 'active'");
    expect(src).toContain("queryClient.setQueryData<CoworkerListResponse>(['coworker-chat', 'coworkers', orgId]");
    expect(src).toContain("status: 'disabled'");
    expect(src).toContain("queryKey: ['coworker-chat', 'coworkers', orgId]");
    const lib = readFileSync(new URL('../src/lib/coworker-chat.ts', import.meta.url), 'utf8');
    expect(lib).toContain("method: 'PUT'");
  });
});
