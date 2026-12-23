// SPDX-License-Identifier: AGPL-3.0-only
// Unit, bilingual SSR, zero-secret, and mounted DOM tests for Wave 40C post-sign printable receipt card (#12135).
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignPostSignReceiptCard } from '../src/components/sign/SignPostSignReceiptCard.tsx';
import {
  buildPostSignReceiptModel,
  clearDirectHandoffReceiptMeta,
  consumeDirectHandoffReceiptMeta,
  formatPostSignReceiptTimestamp,
  rememberDirectHandoffReceiptMeta,
  sanitizeReceiptText,
} from '../src/features/sign/post-sign-receipt.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ children }: { children?: unknown }) => <>{children as never}</>,
  DialogContent: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  DialogDescription: ({ children }: { children?: unknown }) => <p>{children as never}</p>,
  DialogFooter: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  DialogHeader: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  DialogTitle: ({ children }: { children?: unknown }) => <h2>{children as never}</h2>,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  API_BASE: '',
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'org-alpha',
}));

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  queryClient: {},
  client: {},
  clientForOrg: () => ({}),
  orglessClient: {},
  getCurrentOrg: () => 'demo',
  errorMessage: (e: unknown) => String(e),
  isStepUpRequired: () => false,
  apiFetch: vi.fn(),
  fetchFile: vi.fn(),
  uploadFiles: vi.fn(),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SignCustomerStatusPortalCard } = await import('../src/routes/sign-ceremony.tsx');
const { SignDirectCompletedView } = await import('../src/routes/sign-direct.tsx');

function renderLocale(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {element}
    </IntlProvider>,
  );
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

describe('buildPostSignReceiptModel pure helper (#12135)', () => {
  it('classifies single-party sealed completion accurately', () => {
    const model = buildPostSignReceiptModel({
      title: '  Hop dong dich vu thiet ke  ',
      orgName: '  Cong ty TNHH Minh Anh  ',
      status: 'completed',
      signerRole: 'signer',
      signerName: 'Nguyen Van A',
      roleLabel: 'Ben B',
      completedAt: '2026-12-20T09:15:00.000Z',
      hasSealedPdf: true,
      hasCertificate: true,
    });

    expect(model.documentTitle).toBe('Hop dong dich vu thiet ke');
    expect(model.orgName).toBe('Cong ty TNHH Minh Anh');
    expect(model.signerName).toBe('Nguyen Van A');
    expect(model.roleLabel).toBe('Ben B');
    expect(model.signerRole).toBe('signer');
    expect(model.completionStage).toBe('sealed');
    expect(model.isMultiParty).toBe(false);
    expect(model.totalParties).toBe(1);
    expect(model.signedParties).toBe(1);
    expect(model.remainingParties).toBe(0);
    expect(model.completedAtIso).toBe('2026-12-20T09:15:00.000Z');
  });

  it('classifies multi-party final-signer completion before seal finishes as all_signed_sealing', () => {
    const model = buildPostSignReceiptModel({
      title: 'Hop dong hop tac 2026',
      status: 'completed',
      signerRole: 'approver',
      hasSealedPdf: false,
      hasCertificate: false,
      signers: [
        { name: 'Ben A', status: 'signed', signedAt: '2026-12-20T08:00:00.000Z' },
        { name: 'Ben B', status: 'signed', signedAt: '2026-12-20T09:00:00.000Z' },
      ],
    });

    expect(model.completionStage).toBe('all_signed_sealing');
    expect(model.isMultiParty).toBe(true);
    expect(model.signerRole).toBe('approver');
    expect(model.totalParties).toBe(2);
    expect(model.signedParties).toBe(2);
    expect(model.remainingParties).toBe(0);
  });

  it('counts remaining parties accurately on multi-party partial completion', () => {
    const model = buildPostSignReceiptModel({
      title: 'Bien ban nghiem thu',
      status: 'in_progress',
      signerRole: 'signer',
      signers: [
        { name: 'Ben A', status: 'signed', signedAt: '2026-12-20T08:00:00.000Z' },
        { name: 'Ben B', status: 'pending', signedAt: null },
        { name: 'Ben C', status: 'waiting', signedAt: null },
      ],
    });

    expect(model.completionStage).toBe('waiting_other_parties');
    expect(model.isMultiParty).toBe(true);
    expect(model.totalParties).toBe(3);
    expect(model.signedParties).toBe(1);
    expect(model.remainingParties).toBe(2);
  });

  it('handles partial completion right after submit when signers array is absent', () => {
    const generic = buildPostSignReceiptModel({
      title: 'Hop dong khung',
      status: 'in_progress',
      completedAt: '2026-12-20T10:00:00.000Z',
    });
    expect(generic.completionStage).toBe('waiting_other_parties');
    expect(generic.isMultiParty).toBe(true);
    expect(generic.remainingParties).toBeNull();

    const countersign = buildPostSignReceiptModel({
      title: 'Thoa thuan bao mat NDA',
      status: 'in_progress',
      hasCountersigner: true,
      countersignerRoleLabel: 'Giam doc',
    });
    expect(countersign.completionStage).toBe('waiting_other_parties');
    expect(countersign.isMultiParty).toBe(true);
    expect(countersign.totalParties).toBe(2);
    expect(countersign.signedParties).toBe(1);
    expect(countersign.remainingParties).toBe(1);
    expect(countersign.countersignerRoleLabel).toBe('Giam doc');
  });

  it('distinguishes signer signedAt from envelope completedAt when the two timestamps differ', () => {
    const afterSubmit = buildPostSignReceiptModel({
      title: 'Hop dong 2 ben',
      status: 'completed',
      signedAt: '2026-12-21T03:00:00.000Z',
      completedAt: '2026-12-25T09:00:00.000Z',
    });
    expect(afterSubmit.timestampKind).toBe('signer_signed_at');
    expect(afterSubmit.timestampIso).toBe('2026-12-21T03:00:00.000Z');

    const reopened = buildPostSignReceiptModel({
      title: 'Hop dong 2 ben',
      status: 'completed',
      completedAt: '2026-12-25T09:00:00.000Z',
      hasSealedPdf: true,
    });
    expect(reopened.timestampKind).toBe('envelope_completed_at');
    expect(reopened.timestampIso).toBe('2026-12-25T09:00:00.000Z');

    const afterSubmitHtml = renderLocale(
      <SignPostSignReceiptCard
        receipt={{
          title: 'Hop dong 2 ben',
          status: 'in_progress',
          signedAt: '2026-12-21T03:00:00.000Z',
        }}
      />,
      'vi',
    );
    expect(afterSubmitHtml).toContain('Thời điểm bạn ký');
    expect(afterSubmitHtml).toContain('10:00');

    const reopenedHtml = renderLocale(
      <SignPostSignReceiptCard
        receipt={{
          title: 'Hop dong 2 ben',
          status: 'completed',
          completedAt: '2026-12-25T09:00:00.000Z',
          hasSealedPdf: true,
        }}
      />,
      'en',
    );
    expect(reopenedHtml).toContain('Envelope completed at');
    expect(reopenedHtml).toContain('16:00');
  });

  it('stores and consumes non-secret direct-link countersigner metadata once across handoff', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    });

    rememberDirectHandoffReceiptMeta({
      hasCountersigner: true,
      countersignerRoleLabel: 'Giam doc dieu hanh',
    });
    const first = consumeDirectHandoffReceiptMeta();
    expect(first).toEqual({
      hasCountersigner: true,
      countersignerRoleLabel: 'Giam doc dieu hanh',
    });
    expect(consumeDirectHandoffReceiptMeta()).toBeNull();

    rememberDirectHandoffReceiptMeta({
      hasCountersigner: true,
      countersignerRoleLabel: 'Truong phong',
    });
    clearDirectHandoffReceiptMeta();
    expect(consumeDirectHandoffReceiptMeta()).toBeNull();

    // Non-countersigner handoff (e.g. from /-/sign/p/<org> or 1-party /-/sign/d) clears prior stale metadata.
    rememberDirectHandoffReceiptMeta({
      hasCountersigner: true,
      countersignerRoleLabel: 'Org A Director',
    });
    rememberDirectHandoffReceiptMeta({
      hasCountersigner: false,
      countersignerRoleLabel: null,
    });
    expect(consumeDirectHandoffReceiptMeta()).toBeNull();
  });

  it('formats valid timestamps in Asia/Ho_Chi_Minh and rejects invalid strings', () => {
    expect(formatPostSignReceiptTimestamp('2026-12-20T09:15:00.000Z', 'vi')).toContain('16:15');
    expect(formatPostSignReceiptTimestamp('2026-12-20T09:15:00.000Z', 'en')).toContain('16:15');
    expect(formatPostSignReceiptTimestamp('not-a-date', 'vi')).toBeNull();
    expect(formatPostSignReceiptTimestamp(null, 'en')).toBeNull();
    expect(sanitizeReceiptText('   ')).toBeNull();
  });
});

describe('SignPostSignReceiptCard bilingual SSR & zero-secret safety (#12135)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders sealed receipt in VI with print-ready classes and 44px print button', () => {
    const html = renderLocale(
      <SignPostSignReceiptCard
        receipt={{
          title: 'Hop dong thiet ke website',
          orgName: 'Cong ty TNHH Demo',
          status: 'completed',
          signerRole: 'signer',
          signerName: 'Nguyen Van A',
          roleLabel: 'Ben B',
          completedAt: '2026-12-20T08:30:00.000Z',
          hasSealedPdf: true,
          hasCertificate: true,
        }}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="post-sign-receipt-card"');
    expect(html).toContain('sign-post-sign-receipt-sheet');
    expect(html).toContain('Biên nhận ký điện tử');
    expect(html).toContain('Đã hoàn tất niêm phong');
    expect(html).toContain('Hop dong thiet ke website');
    expect(html).toContain('Cong ty TNHH Demo');
    expect(html).toContain('Nguyen Van A');
    expect(html).toContain('Ben B (Người ký)');
    expect(html).toContain('15:30');
    expect(html).toContain('GMT+7');
    expect(html).toContain('In / Lưu biên nhận');
    expect(html).toContain('min-h-11');
    expect(html).toContain('print:hidden');
  });

  it('distinguishes multi-party waiting guidance in VI and EN (singular and plural)', () => {
    const viHtml = renderLocale(
      <SignPostSignReceiptCard
        receipt={{
          title: 'Hop dong cung cap 3 ben',
          status: 'in_progress',
          signerRole: 'signer',
          signers: [
            { name: 'Ben A', status: 'signed', signedAt: '2026-12-20T08:00:00.000Z' },
            { name: 'Ben B', status: 'pending', signedAt: null },
            { name: 'Ben C', status: 'waiting', signedAt: null },
          ],
        }}
      />,
      'vi',
    );

    expect(viHtml).toContain('Đang chờ 2 bên khác ký; bản PDF niêm phong sẽ gửi qua email khi đủ chữ ký.');
    expect(viHtml).toContain('Đã ký 1/3 bên');

    const enPluralHtml = renderLocale(
      <SignPostSignReceiptCard
        receipt={{
          title: 'Tri-party Supply Agreement',
          status: 'in_progress',
          signerRole: 'signer',
          signers: [
            { name: 'Party A', status: 'signed', signedAt: '2026-12-20T08:00:00.000Z' },
            { name: 'Party B', status: 'pending', signedAt: null },
            { name: 'Party C', status: 'waiting', signedAt: null },
          ],
        }}
      />,
      'en',
    );

    expect(enPluralHtml).toContain(
      'Waiting for 2 other parties to sign; the sealed PDF will be emailed once all parties finish.',
    );
    expect(enPluralHtml).toContain('1/3 parties signed');

    const enSingleHtml = renderLocale(
      <SignPostSignReceiptCard
        receipt={{
          title: 'Two-party NDA',
          status: 'in_progress',
          signerRole: 'signer',
          signers: [
            { name: 'Party A', status: 'signed', signedAt: '2026-12-20T08:00:00.000Z' },
            { name: 'Party B', status: 'pending', signedAt: null },
          ],
        }}
      />,
      'en',
    );

    expect(enSingleHtml).toContain(
      'Waiting for 1 other party to sign; the sealed PDF will be emailed once all parties finish.',
    );
  });

  it('renders on /-/sign (SignCustomerStatusPortalCard) and never leaks token, OTP, or PIN', () => {
    const secretToken = 'secret-sign-token-DO-NOT-PRINT-987654';
    const html = renderLocale(
      <SignCustomerStatusPortalCard
        token={secretToken}
        view={{
          state: 'already_completed',
          orgName: 'Ludy SME',
          title: 'Hop dong lao dong',
          status: 'in_progress',
          signerRole: 'signer',
          signerName: 'Tran Thi B',
          roleLabel: 'Nhan vien',
          completedAt: '2026-12-20T09:00:00.000Z',
          hasSealedPdf: false,
          hasCertificate: false,
          signers: [
            {
              name: 'Tran Thi B',
              roleLabel: 'Nhan vien',
              signerRole: 'signer',
              routingOrder: 1,
              status: 'signed',
              signedAt: '2026-12-20T09:00:00.000Z',
            },
            {
              name: 'Giam doc',
              roleLabel: 'Nguoi su dung lao dong',
              signerRole: 'approver',
              routingOrder: 2,
              status: 'pending',
              signedAt: null,
            },
          ],
          deposit: null,
        }}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-ceremony-completed"');
    expect(html).toContain('data-testid="post-sign-receipt-card"');
    expect(html).toContain('Đang chờ 1 bên khác ký; bản PDF niêm phong sẽ gửi qua email khi đủ chữ ký.');
    expect(html).not.toContain(secretToken);
  });

  it('renders on /-/sign/d (SignDirectCompletedView) with countersigner clarity', () => {
    const html = renderLocale(
      <SignDirectCompletedView
        viewState={{
          state: 'already_completed',
          orgName: 'Ludy Direct Org',
          title: 'Thoa thuan NDA truc tiep',
          status: 'in_progress',
          signerRole: 'signer',
          signerName: 'Le Minh C',
          roleLabel: 'Khach hang',
          completedAt: '2026-12-20T10:30:00.000Z',
          hasSealedPdf: false,
          hasCertificate: false,
          hasCountersigner: true,
          countersignerRoleLabel: 'Giam doc phap che',
        }}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-direct-completed"');
    expect(html).toContain('data-testid="post-sign-receipt-card"');
    expect(html).toContain(
      'Đang chờ Giam doc phap che ký đối ứng; bản PDF niêm phong sẽ gửi qua email khi đủ chữ ký.',
    );
    expect(html).toContain('Thoa thuan NDA truc tiep');
    expect(html).toContain('Le Minh C');
  });
});

describe('SignPostSignReceiptCard mounted DOM print interaction (#12135)', () => {
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.teardownScopedDom();
      harness = null;
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('triggers window.print() when clicking In / Luu bien nhan on /-/sign', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const printSpy = vi.fn();
    (globalThis.window as unknown as { print: typeof printSpy }).print = printSpy;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SignCustomerStatusPortalCard
            token="secret-token-never-printed"
            view={{
              state: 'already_completed',
              orgName: 'Cong ty ABC',
              title: 'Hop dong thue van phong',
              status: 'completed',
              signerRole: 'signer',
              signerName: 'Pham Van D',
              roleLabel: 'Ben thue',
              completedAt: '2026-12-20T09:45:00.000Z',
              hasSealedPdf: true,
              hasCertificate: false,
              deposit: null,
            }}
          />
        </IntlProvider>,
      );
    });

    const receiptCard = byTestId(container, 'post-sign-receipt-card');
    expect(receiptCard).not.toBeNull();
    expect(receiptCard?.textContent).toContain('Hop dong thue van phong');
    expect(receiptCard?.textContent).not.toContain('secret-token-never-printed');

    const printBtn = byTestId(container, 'post-sign-receipt-print-btn');
    expect(printBtn).not.toBeNull();
    expect(printBtn?.getAttribute('class') ?? '').toContain('min-h-11');

    await act(async () => {
      printBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(printSpy).toHaveBeenCalledTimes(1);
  });

  it('triggers window.print() when clicking Print / Save receipt on /-/sign/d', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const printSpy = vi.fn();
    (globalThis.window as unknown as { print: typeof printSpy }).print = printSpy;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignDirectCompletedView
            viewState={{
              state: 'already_completed',
              orgName: 'Acme VN',
              title: 'Service Order Direct Link',
              status: 'completed',
              signerRole: 'signer',
              signerName: 'Jane Doe',
              completedAt: '2026-12-20T11:00:00.000Z',
              hasSealedPdf: true,
              hasCertificate: true,
            }}
          />
        </IntlProvider>,
      );
    });

    const printBtn = byTestId(container, 'post-sign-receipt-print-btn');
    expect(printBtn).not.toBeNull();
    expect(printBtn?.textContent).toContain('Print / Save receipt');

    await act(async () => {
      printBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(printSpy).toHaveBeenCalledTimes(1);
  });
});
