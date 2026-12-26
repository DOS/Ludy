// SPDX-License-Identifier: AGPL-3.0-only
// Unit, bilingual SSR, 375px layout, and mounted DOM tests for Wave 47D PostSignReceiptCard (#12733).
import fs from 'node:fs';
import path from 'node:path';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PostSignReceiptCard,
  type PostSignReceiptCardProps,
} from '../src/components/sign/post-sign-receipt-card.tsx';
import {
  buildPostSignReceiptModel,
  sanitizeVerificationSha256,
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
  apiUrl: (pathName: string) => pathName,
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

const SAMPLE_SHA256 = 'a3f5c8e91b2d4f60789a1c3e5b7d9f02468ace13579bdf02468ace13579bdf01';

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

describe('sanitizeVerificationSha256 & model integration (#12733)', () => {
  it('normalizes valid 64-char hex SHA-256 hashes to lowercase and rejects invalid strings', () => {
    expect(sanitizeVerificationSha256(`  ${SAMPLE_SHA256.toUpperCase()}  `)).toBe(SAMPLE_SHA256);
    expect(sanitizeVerificationSha256('')).toBeNull();
    expect(sanitizeVerificationSha256('abc123')).toBeNull();
    expect(sanitizeVerificationSha256('secret-sign-token-987654')).toBeNull();
    expect(sanitizeVerificationSha256('z'.repeat(64))).toBeNull();
    expect(sanitizeVerificationSha256(null)).toBeNull();
    expect(sanitizeVerificationSha256(undefined)).toBeNull();
  });

  it('attaches sanitized verificationSha256 on buildPostSignReceiptModel', () => {
    const model = buildPostSignReceiptModel({
      title: 'Hop dong dich vu 2026',
      status: 'completed',
      hasSealedPdf: true,
      sealedSha256: SAMPLE_SHA256.toUpperCase(),
    });
    expect(model.verificationSha256).toBe(SAMPLE_SHA256);
    expect(model.completionStage).toBe('sealed');
  });
});

describe('PostSignReceiptCard bilingual SSR, 375px layout & copy-ratchet (#12733)', () => {
  it('renders sealed receipt with SHA-256 hash, 1-tap download button, and 375px mobile guards in VI', () => {
    const props: PostSignReceiptCardProps = {
      receipt: {
        title: 'Hop_dong_dich_vu_sieu_dai_khong_ngat_dong_2026_final',
        orgName: 'Cong ty TNHH Minh Anh',
        status: 'completed',
        signerRole: 'signer',
        signerName: 'Nguyen Van A',
        roleLabel: 'Ben B',
        completedAt: '2026-12-25T05:30:00.000Z',
        hasSealedPdf: true,
        sealedSha256: SAMPLE_SHA256,
      },
      onDownloadSealed: vi.fn(),
    };
    const html = renderLocale(<PostSignReceiptCard {...props} />, 'vi');

    expect(html).toContain('data-testid="post-sign-receipt-card"');
    expect(html).toContain('data-testid="post-sign-receipt-stage-badge"');
    expect(html).toContain('Đã hoàn tất niêm phong');
    expect(html).toContain('data-testid="post-sign-receipt-hash-section"');
    expect(html).toContain(SAMPLE_SHA256);
    expect(html).toContain('data-testid="post-sign-receipt-copy-hash-btn"');
    expect(html).toContain('Sao chép mã');
    expect(html).toContain('data-testid="post-sign-receipt-download-btn"');
    expect(html).toContain('Tải bản PDF đã niêm phong');
    expect(html).toContain('min-h-11');
    expect(html).toContain('min-w-0');
    expect(html).toContain('overflow-hidden');
    expect(html).toContain('break-all');
    expect(html).toContain('[overflow-wrap:anywhere]');
    expect(html).not.toContain('—');
    expect(html).not.toContain('–');
  });

  it('renders waiting-for-others badge and hides sealed download CTA in EN when not yet sealed', () => {
    const html = renderLocale(
      <PostSignReceiptCard
        receipt={{
          title: 'Two-party Service Agreement',
          status: 'in_progress',
          signerRole: 'signer',
          signerName: 'Alex Tran',
          signedAt: '2026-12-25T05:00:00.000Z',
          hasSealedPdf: false,
          signers: [
            { name: 'Alex Tran', status: 'signed', signedAt: '2026-12-25T05:00:00.000Z' },
            { name: 'Director', status: 'pending', signedAt: null },
          ],
        }}
        onDownloadSealed={vi.fn()}
      />,
      'en',
    );

    expect(html).toContain('Waiting for other parties');
    expect(html).not.toContain('data-testid="post-sign-receipt-download-btn"');
    expect(html).not.toContain('data-testid="post-sign-receipt-hash-section"');
    expect(html).not.toContain('—');
  });

  it('enforces EN/VI i18n parity and <= 140 chars copy-ratchet on sign.ceremony.receipt', () => {
    const enReceipt = ((catalog('en') as Record<string, unknown>).sign as Record<string, unknown>)
      .ceremony as Record<string, unknown>;
    const viReceipt = ((catalog('vi') as Record<string, unknown>).sign as Record<string, unknown>)
      .ceremony as Record<string, unknown>;
    const enMap = enReceipt.receipt as Record<string, string>;
    const viMap = viReceipt.receipt as Record<string, string>;

    expect(Object.keys(enMap).sort()).toEqual(Object.keys(viMap).sort());
    for (const [key, value] of Object.entries(enMap)) {
      expect(value.length, `en.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(value, `en.${key} contains em dash`).not.toMatch(/[—–]/);
    }
    for (const [key, value] of Object.entries(viMap)) {
      expect(value.length, `vi.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(value, `vi.${key} contains em dash`).not.toMatch(/[—–]/);
    }
  });

  it('contains zero AI or network fetch dependencies (100% deterministic / AI-off)', () => {
    const source = fs.readFileSync(
      path.resolve(import.meta.dirname, '../src/components/sign/post-sign-receipt-card.tsx'),
      'utf8',
    );
    expect(source).toContain('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(source).not.toMatch(/\buseAiAvailability\b/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\bapiFetch\b/);
    expect(source).not.toMatch(/packages\/agent/);
    expect(source).not.toMatch(/openai/i);
  });
});

describe('PostSignReceiptCard mounted DOM interactions (#12733)', () => {
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.teardownScopedDom();
      harness = null;
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('copies SHA-256 hash in 1 tap, announces via live region, and triggers 1-tap sealed PDF download', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
    });
    const onDownloadSealed = vi.fn(async () => {});

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <PostSignReceiptCard
            receipt={{
              title: 'Master Services Agreement',
              orgName: 'Ludy SME',
              status: 'completed',
              signerRole: 'signer',
              signerName: 'Jane Doe',
              completedAt: '2026-12-25T05:30:00.000Z',
              hasSealedPdf: true,
              sealedSha256: SAMPLE_SHA256,
            }}
            onDownloadSealed={onDownloadSealed}
          />
        </IntlProvider>,
      );
    });

    const copyBtn = byTestId(container, 'post-sign-receipt-copy-hash-btn');
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.getAttribute('class') ?? '').toContain('min-h-11');

    await act(async () => {
      copyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(SAMPLE_SHA256);
    expect(copyBtn?.getAttribute('data-copied')).toBe('');
    expect(copyBtn?.getAttribute('disabled')).toBeNull();

    const copyStatus = byTestId(container, 'post-sign-receipt-copy-status');
    expect(copyStatus?.getAttribute('role')).toBe('status');
    expect(copyStatus?.textContent).toContain('Copied');

    const downloadBtn = byTestId(container, 'post-sign-receipt-download-btn');
    expect(downloadBtn).not.toBeNull();
    expect(downloadBtn?.getAttribute('class') ?? '').toContain('min-h-11');

    await act(async () => {
      downloadBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(onDownloadSealed).toHaveBeenCalledTimes(1);
  });

  it('surfaces copy failure cleanly without disabling retry when clipboard write rejects', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const writeText = vi.fn(async () => {
      throw new Error('Permission denied');
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
    });

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <PostSignReceiptCard
            receipt={{
              title: 'Hop dong dich vu',
              status: 'completed',
              hasSealedPdf: true,
              sealedSha256: SAMPLE_SHA256,
            }}
            downloadError="Khong tai duoc tep PDF"
          />
        </IntlProvider>,
      );
    });

    const copyBtn = byTestId(container, 'post-sign-receipt-copy-hash-btn');
    await act(async () => {
      copyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(copyBtn?.getAttribute('data-failed')).toBe('');
    expect(copyBtn?.getAttribute('disabled')).toBeNull();
    expect(byTestId(container, 'post-sign-receipt-copy-status')?.textContent).toContain('Không sao chép được');
    expect(byTestId(container, 'post-sign-receipt-download-error')?.textContent).toContain('Khong tai duoc tep PDF');
  });

  it('wires SHA-256 receipt and 1-tap sealed PDF download inside SignCustomerStatusPortalCard without leaking token', () => {
    const secretToken = 'secret-portal-token-DO-NOT-SHOW';
    const html = renderLocale(
      <SignCustomerStatusPortalCard
        token={secretToken}
        view={{
          state: 'already_completed',
          orgName: 'Ludy SME',
          title: 'Hop dong hop tac',
          status: 'completed',
          signerRole: 'signer',
          signerName: 'Nguyen Van A',
          completedAt: '2026-12-25T05:30:00.000Z',
          hasSealedPdf: true,
          hasCertificate: true,
          sealedSha256: SAMPLE_SHA256,
          deposit: null,
        }}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="post-sign-receipt-card"');
    expect(html).toContain('data-testid="post-sign-receipt-hash-value"');
    expect(html).toContain(SAMPLE_SHA256);
    expect(html).toContain('data-testid="post-sign-receipt-download-btn"');
    expect(html).not.toContain(secretToken);
  });

  it('computes downloaded PDF SHA-256 with honest local label when server omits sealedSha256 and routes receipt errors without duplicating portal alert', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
    const expectedDigestBuf = await globalThis.crypto.subtle.digest('SHA-256', pdfBytes);
    const expectedHex = Array.from(new Uint8Array(expectedDigestBuf), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');

    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ludy-test-sealed');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const linkClickSpy = vi.fn();
    const origCreateElement = globalThis.document.createElement.bind(globalThis.document);
    vi.spyOn(globalThis.document, 'createElement').mockImplementation(((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === 'a') {
        (el as unknown as { click: () => void }).click = linkClickSpy;
      }
      return el;
    }) as typeof globalThis.document.createElement);
    const writeText = vi.fn(async () => {});
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
    });

    const onDownloadArtifact = vi
      .fn<(token: string, artifact: 'sealed' | 'certificate') => Promise<Uint8Array>>()
      .mockResolvedValueOnce(pdfBytes)
      .mockRejectedValueOnce(new Error('Network unavailable'));

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SignCustomerStatusPortalCard
            token="secret-portal-token-runtime"
            onDownloadArtifact={onDownloadArtifact}
            view={{
              state: 'already_completed',
              orgName: 'Ludy SME',
              title: 'Service Agreement',
              status: 'completed',
              signerRole: 'signer',
              signerName: 'Jane Doe',
              completedAt: '2026-12-25T05:30:00.000Z',
              hasSealedPdf: true,
              hasCertificate: true,
              deposit: null,
            }}
          />
        </IntlProvider>,
      );
    });

    expect(byTestId(container, 'post-sign-receipt-hash-section')).toBeNull();

    const downloadBtn = byTestId(container, 'post-sign-receipt-download-btn');
    expect(downloadBtn).not.toBeNull();
    await act(async () => {
      downloadBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    await vi.waitFor(() => {
      expect(byTestId(container, 'post-sign-receipt-hash-value')?.textContent).toBe(expectedHex);
      expect(byTestId(container, 'post-sign-receipt-download-btn')?.getAttribute('disabled')).toBeNull();
    });

    expect(onDownloadArtifact).toHaveBeenNthCalledWith(1, 'secret-portal-token-runtime', 'sealed');
    expect(linkClickSpy).toHaveBeenCalledTimes(1);
    expect(byTestId(container, 'post-sign-receipt-download-error')).toBeNull();
    expect(byTestId(container, 'post-sign-receipt-hash-label')?.textContent).toBe('SHA-256 of downloaded PDF');
    expect(byTestId(container, 'post-sign-receipt-hash-hint')?.textContent).toContain(
      'Computed locally from your downloaded PDF',
    );
    expect(byTestId(container, 'post-sign-receipt-hash-hint')?.textContent).not.toContain('not been altered');

    const copyBtn = byTestId(container, 'post-sign-receipt-copy-hash-btn');
    await act(async () => {
      copyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(writeText).toHaveBeenCalledWith(expectedHex);

    await act(async () => {
      downloadBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    await vi.waitFor(() => {
      expect(byTestId(container, 'post-sign-receipt-download-error')).not.toBeNull();
    });

    expect(onDownloadArtifact).toHaveBeenNthCalledWith(2, 'secret-portal-token-runtime', 'sealed');
    expect(byTestId(container, 'portal-download-error')).toBeNull();
  });
});
