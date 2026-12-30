// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM test for SignPublicHubPage cross-origin ceremony handoff (#13922, #13954):
// - On an org subdomain mapped in VITE_PUBLIC_SUBDOMAIN_MAP (e.g. https://acme.ludy.so/sign -> https://app.ludy.so),
//   starting a signing ceremony calls window.location.replace('https://app.ludy.so/-/sign#<token>'),
//   does NOT call router navigate(), and keeps direct-start-btn disabled (redirecting guard) so a
//   second submit/click cannot invoke publicHubSignApi.start() twice.
import { act } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicDirectSignViewState, PublicHubListResponse } from '../src/lib/sign-api.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const navigateMock = vi.fn();
const startMock = vi.fn();
const listMock = vi.fn();
const viewMock = vi.fn();
const pdfMock = vi.fn();

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useNavigate: () => navigateMock,
  useParams: () => ({ orgSlug: 'acme' }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://api.ludy.so',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'acme',
}));

vi.mock('../src/components/sign/pdf-canvas-viewer.tsx', () => ({
  PdfCanvasViewer: () => <div data-testid="mock-pdf-viewer" />,
}));

vi.mock('../src/lib/sign-api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sign-api.ts')>();
  return {
    ...actual,
    publicHubSignApi: {
      ...actual.publicHubSignApi,
      list: listMock,
      view: viewMock,
      pdf: pdfMock,
      start: startMock,
    },
  };
});

// Configure subdomain map BEFORE loading sign-public-hub.tsx (public-portal-url reads env at module load).
vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_BASE', 'ludy.vn');
vi.stubEnv('VITE_PUBLIC_SUBDOMAIN_MAP', 'https://app.ludy.so=ludy.so');

// Install a scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 tracks form events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SignPublicHubPage } = await import('../src/routes/sign-public-hub.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

async function flushMicrotasks(turns = 6): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) await Promise.resolve();
  });
}

async function typeInput(node: FakeDomNode | null, nextValue: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    if (!node) return;
    if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
    node.focus();
    valueSetter.call(node, nextValue);
    node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  });
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.focus();
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

async function submitForm(form: FakeDomNode | null): Promise<void> {
  expect(form).not.toBeNull();
  await act(async () => {
    form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
  });
}

const SIGNING_TOKEN = 'A'.repeat(43);

const HUB_RESPONSE: PublicHubListResponse = {
  orgSlug: 'acme',
  orgName: 'Acme VN',
  items: [
    {
      templateId: 'tpl-1',
      title: 'Hợp đồng dịch vụ',
      description: 'Ký trực tuyến qua cổng công khai',
      roleLabel: 'Bên B',
      signerRole: 'signer',
      pageCount: 1,
      requireEmailOtp: false,
      hasCountersigner: true,
    },
  ],
};

const READY_VIEW: PublicDirectSignViewState = {
  state: 'ready',
  orgName: 'Acme VN',
  title: 'Hợp đồng dịch vụ',
  description: 'Ký trực tuyến qua cổng công khai',
  message: null,
  roleLabel: 'Bên B',
  signerRole: 'signer',
  emailRequired: true,
  requireEmailOtp: false,
  otpVerified: false,
  verifiedEmail: null,
  pageCount: 1,
  fieldCount: 1,
  mergeVariables: [],
  hasCountersigner: true,
  countersignerRoleLabel: 'Đại diện Bên A',
};

describe('SignPublicHubPage cross-origin ceremony handoff (#13922, #13954)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.unstubAllGlobals();
    navigateMock.mockReset();
    startMock.mockReset();
    listMock.mockReset();
    viewMock.mockReset();
    pdfMock.mockReset();
  });

  it('replaces location with https://<appOrigin>/-/sign#<token>, skips navigate, and keeps start button disabled against double submit', async () => {
    const body = domHarness.installScopedDom();
    const replaceSpy = vi.fn();
    vi.stubGlobal('location', {
      origin: 'https://acme.ludy.so',
      href: 'https://acme.ludy.so/sign',
      pathname: '/sign',
      search: '',
      hash: '',
      replace: replaceSpy,
    });

    listMock.mockResolvedValueOnce(HUB_RESPONSE);
    viewMock.mockResolvedValueOnce(READY_VIEW);
    pdfMock.mockResolvedValueOnce(new Uint8Array([37, 80, 68, 70]));
    startMock.mockResolvedValueOnce({
      envelopeId: 'env-1',
      signerId: 'sig-1',
      signingToken: SIGNING_TOKEN,
    });

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignPublicHubPage orgSlug="acme" />
        </IntlProvider>,
      );
    });
    await flushMicrotasks();

    await clickNode(byTestId(container, 'sign-public-hub-open-tpl-1'));
    await flushMicrotasks();

    await typeInput(byTestId(container, 'direct-recipient-name-input'), 'Nguyen Van A');
    await typeInput(byTestId(container, 'direct-recipient-email-input'), 'signer@acme.example');

    const form = byTestId(container, 'sign-direct-start-form');
    await submitForm(form);
    await flushMicrotasks();

    expect(startMock).toHaveBeenCalledTimes(1);
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(replaceSpy).toHaveBeenCalledWith(`https://app.ludy.so/-/sign#${SIGNING_TOKEN}`);
    expect(navigateMock).not.toHaveBeenCalled();

    const startBtn = byTestId(container, 'direct-start-btn');
    expect(startBtn).not.toBeNull();
    expect(startBtn?.disabled).toBe(true);
    expect(startBtn?.getAttribute('aria-busy')).toBe('true');

    // A second click or submit while redirecting must NOT invoke start() again.
    await clickNode(startBtn);
    await submitForm(form);
    await flushMicrotasks();

    expect(startMock).toHaveBeenCalledTimes(1);
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
  });
});
