// SPDX-License-Identifier: AGPL-3.0-only
// Frontend & approval card unit tests for CRM recurring retainers (#12304, Wave E2):
// - ?tab=renewals URL routing helpers in deal-board.ts.
// - Retainer status/date/due-state pure helpers.
// - EngageProposalCard rendering for crm.retainer_renewal in VI and EN (Dy attribution,
//   AI vs deterministic badge, plain-text XSS escaping, renewal deal link, zero "Hỏi Dy" chat triggers).
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EngageProposalView } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { dealTopTabOf, normalizeDealView, readDealView, withDealView } from '../src/lib/deal-board.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: { children: unknown; [k: string]: unknown }) => (
    <a data-to={String(rest.to ?? '')}>{children as string}</a>
  ),
  useParams: () => ({ slug: 'acme' }),
}));
vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  client: {},
  queryClient: { invalidateQueries: vi.fn() },
  errorMessage: (e: unknown) => String(e),
}));
vi.mock('../src/lib/coworker-names.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/coworker-names.ts')>();
  return { ...original, useCoworkerNames: () => original.DEFAULT_COWORKER_NAMES };
});

const { EngageProposalCard, engageApproveKey } = await import('../src/components/engage-proposal-card.tsx');
const { defaultNextRenewalDate, retainerCycleStatusKey, retainerStatusVariant } = await import('../src/components/retainer-drawer.tsx');
const { retainerDueState } = await import('../src/components/deal-renewals-tab.tsx');

const RENEWAL_DEAL_ID = '11111111-1111-4111-8111-111111111111';
const RETAINER_ID = '22222222-2222-4222-8222-222222222222';
const CYCLE_ID = '33333333-3333-4333-8333-333333333333';

const renewalEngage: EngageProposalView = {
  command: 'crm.retainer.renewal_approve',
  about: [
    { label: 'party', value: 'Công ty TNHH Hoa Sen' },
    { label: 'retainerTitle', value: 'Gói bảo trì hàng tháng' },
    { label: 'retainerCadence', value: 'monthly' },
    { label: 'renewalDate', value: '2027-02-28' },
    { label: 'renewalDeal', value: 'Gia hạn: Gói bảo trì hàng tháng (2027-02-28)' },
    { label: 'renewalLines', value: '1 gói × Dịch vụ bảo trì · 15.000.000 đ' },
    { label: 'renewalCheckin', value: 'Chào anh/chị <script>alert(1)</script> kỳ gia hạn sắp tới.' },
  ],
  fields: [
    { key: 'retainerId', value: RETAINER_ID, long: false },
    { key: 'cycleId', value: CYCLE_ID, long: false },
    { key: 'renewalDealId', value: RENEWAL_DEAL_ID, long: false },
    { key: 'cadence', value: 'monthly', long: false },
    { key: 'renewalDate', value: '2027-02-28', long: false },
    { key: 'validUntil', value: '2027-03-15', long: false },
    { key: 'currency', value: 'VND', long: false },
    {
      key: 'lines',
      value: JSON.stringify([
        { kind: 'item', description: 'Dịch vụ bảo trì', unit: 'gói', quantity: '1', unitPrice: '15000000', vatRate: '10%' },
      ]),
      long: true,
    },
    { key: 'checkinDraft', value: 'Chào anh/chị <script>alert(1)</script> kỳ gia hạn sắp tới.', long: true },
    { key: 'aiOrigin', value: 'deterministic', long: false },
  ],
};

const renderRenewalCard = (locale: 'vi' | 'en', engage: EngageProposalView = renewalEngage) => {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <EngageProposalCard engage={engage} kind="crm.retainer_renewal" status="pending" client={null} slug="acme" />
      </IntlProvider>
    </I18nProvider>,
  );
};

const RUNNER_TZ = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Asia/Ho_Chi_Minh';
});
afterAll(() => {
  if (RUNNER_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = RUNNER_TZ;
});

describe('CRM recurring retainers UI helpers and EngageProposalCard (#12304)', () => {
  it('supports ?tab=renewals under the overview top tab', () => {
    expect(normalizeDealView('renewals')).toBe('renewals');
    expect(readDealView('?tab=renewals')).toBe('renewals');
    expect(dealTopTabOf('renewals')).toBe('overview');
    expect(withDealView('', 'renewals')).toBe('?tab=renewals');
  });

  it('computes default next renewal dates with month-end clamping and due-state badges', () => {
    expect(defaultNextRenewalDate('monthly', '2027-01-31')).toBe('2027-02-28');
    expect(defaultNextRenewalDate('monthly', '2028-01-31')).toBe('2028-02-29');
    expect(retainerStatusVariant('active')).toBe('success');
    expect(retainerStatusVariant('paused')).toBe('warning');
    expect(retainerStatusVariant('cancelled')).toBe('outline');
    expect(retainerDueState('2027-01-20', 14, '2027-01-10')).toBe('due');
    expect(retainerDueState('2027-01-30', 14, '2027-01-10')).toBe('upcoming');
    expect(retainerDueState('2027-03-15', 14, '2027-01-10')).toBe('scheduled');
    expect(retainerCycleStatusKey({ status: 'proposal_pending', proposalStatus: 'pending' })).toBe('proposal_pending');
    expect(retainerCycleStatusKey({ status: 'proposal_pending', proposalStatus: 'rejected' })).toBe('proposal_rejected');
    expect(retainerCycleStatusKey({ status: 'proposal_pending', proposalStatus: 'expired' })).toBe('proposal_expired');
    expect(retainerCycleStatusKey({ status: 'quoted', proposalStatus: 'executed' })).toBe('quoted');
  });

  it('renders crm.retainer_renewal in Vietnamese with Dy attribution, plain-text escaping, renewal deal link, and zero Hỏi Dy triggers', () => {
    expect(engageApproveKey('crm.retainer_renewal')).toBe('engageApprove.crm_retainer_renewal');
    const html = renderRenewalCard('vi');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('Dy');
    expect(html).toContain('Gói bảo trì hàng tháng');
    expect(html).toContain('Hàng tháng');
    expect(html).toContain('Mở cơ hội gia hạn');
    expect(html).toContain('Mẫu mặc định (khi tắt AI)');
    expect(html).not.toContain(RETAINER_ID);
    expect(html).not.toContain(CYCLE_ID);
    expect(html).not.toContain('Hỏi Dy');
  });

  it('renders crm.retainer_renewal in English with AI badge when aiOrigin is ai', () => {
    const aiEngage: EngageProposalView = {
      ...renewalEngage,
      fields: renewalEngage.fields.map((f) => (f.key === 'aiOrigin' ? { ...f, value: 'ai' } : f)),
    };
    const html = renderRenewalCard('en', aiEngage);
    expect(html).toContain('Dy');
    expect(html).toContain('Monthly');
    expect(html).toContain('Open the renewal deal');
    expect(html).toContain('Dy AI (metered)');
    expect(html).toContain('Nothing has happened yet');
    expect(html).not.toContain('Ask Dy');
  });
});
