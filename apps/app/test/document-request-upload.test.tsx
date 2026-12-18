// SPDX-License-Identifier: AGPL-3.0-only
// Public Finance document-request upload page tests (#9726, Wave 4B Step 2-2): /-/doc-upload#<token>.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentRequestPublicView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  return { errorMessage: (e: unknown) => String(e), queryClient: client.current };
});

const titles = vi.hoisted(() => [] as (string | null | undefined)[]);
vi.mock('../src/lib/screen-title.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useScreenTitle: (name: string | null | undefined) => void titles.push(name),
}));

const {
  DocumentRequestUploadPage,
  DocumentRequestUploadView,
  documentRequestViewOf,
} = await import('../src/routes/document-request-upload.tsx');
const {
  DOCUMENT_REQUEST_MAX_UPLOAD_BYTES,
  addNoindexMeta,
  documentRequestShareUrl,
  documentRequestTokenOfHash,
  loadDocumentRequestPublicView,
  uploadDocumentRequestFile,
  validateDocumentRequestFile,
} = await import('../src/lib/document-request-link.ts');
const { ApiError } = await import('../src/lib/errors.ts');

const TOKEN = 'd'.repeat(43);

const sampleView = (over: Partial<DocumentRequestPublicView> = {}): DocumentRequestPublicView => ({
  orgName: 'Công ty TNHH Minh Khang',
  dueDate: '2026-12-28',
  note: 'Vui lòng gửi hóa đơn GTGT và ủy nhiệm chi.\nCảm ơn <script>alert(1)</script>!',
  status: 'sent',
  uploadCount: 2,
  maxUploads: 20,
  items: [
    {
      id: '00000000-0000-4000-8000-000000000101',
      bankDate: '2026-12-10',
      amount: '-12500000',
      description: 'Thanh toan hoa don 001',
      status: 'pending',
      receivedCount: 0,
    },
    {
      id: '00000000-0000-4000-8000-000000000102',
      bankDate: '2026-12-11',
      amount: '-3400000',
      description: 'Chi phi van chuyen',
      status: 'received',
      receivedCount: 2,
    },
    {
      id: '00000000-0000-4000-8000-000000000103',
      bankDate: '2026-12-12',
      amount: '8900000',
      description: 'Thu tien khach hang B',
      status: 'matched',
      receivedCount: 1,
    },
    {
      id: '00000000-0000-4000-8000-000000000104',
      bankDate: '2026-12-13',
      amount: '-50000',
      description: 'Phi chuyen khoan ngan hang',
      status: 'waived',
      receivedCount: 0,
    },
  ],
  ...over,
});

function renderPage(locale: 'vi' | 'en', data: DocumentRequestPublicView | null | undefined): string {
  const qc = client.current;
  qc.clear();
  if (data !== undefined) qc.setQueryData(['document-request-public-view', TOKEN], data);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <DocumentRequestUploadPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const renderView = (
  props: Parameters<typeof DocumentRequestUploadView>[0],
  locale: 'vi' | 'en' = 'vi',
) =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <DocumentRequestUploadView {...props} />
    </IntlProvider>,
  );

describe('public document-request upload page (#9726)', () => {
  const saved = (globalThis as { window?: unknown }).window;
  beforeAll(() => {
    (globalThis as { window?: unknown }).window = {
      location: { hash: `#${TOKEN}`, search: '' },
      localStorage: { getItem: () => null, setItem: () => undefined },
    };
  });
  afterAll(() => {
    (globalThis as { window?: unknown }).window = saved;
  });
  beforeEach(() => {
    client.current.clear();
    titles.length = 0;
  });

  it('renders org name, due date, quota, escaped note, checklist statuses, per-item upload and dropzone in Vietnamese', () => {
    const html = renderPage('vi', sampleView());
    expect(html).toContain('Yêu cầu từ Công ty TNHH Minh Khang');
    expect(html).toContain('Hạn gửi: 28/12/2026');
    expect(html).toContain('Đã gửi 2/20 tệp');
    expect(html).toContain('Vui lòng gửi hóa đơn GTGT và ủy nhiệm chi.');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Chờ gửi');
    expect(html).toContain('Đã nhận');
    expect(html).toContain('Đã khớp');
    expect(html).toContain('Bỏ qua');
    expect(html).toContain('Đã nhận 2 tệp');
    expect(html).toContain('Tải lên chứng từ');
    expect(html).toContain('Gửi thêm tệp');
    expect(html).toContain('data-testid="doc-upload-dropzone"');
    expect(html).toContain('PDF, JPG, PNG, WEBP, XML');
    expect(html).toContain('min-h-11');
    expect(html.match(/data-testid="doc-upload-item"/g)).toHaveLength(4);
    expect(titles).toContain('Gửi chứng từ cho Công ty TNHH Minh Khang');
  });

  it('renders localized English UI without hardcoded Vietnamese', () => {
    const html = renderPage('en', sampleView());
    expect(html).toContain('Requested by Công ty TNHH Minh Khang');
    expect(html).toContain('2/20 files uploaded');
    expect(html).toContain('Pending');
    expect(html).toContain('Received');
    expect(html).toContain('Matched');
    expect(html).toContain('Waived');
    expect(html).toContain('Upload document');
    expect(html).toContain('Choose file to upload');
    expect(html).not.toContain('Chờ gửi');
    expect(html).not.toContain('Tải lên chứng từ');
  });

  it('shows neutral non-leaking invalid state for 404 or missing/malformed token', () => {
    const invalidVi = renderPage('vi', null);
    expect(invalidVi).toContain('data-testid="doc-upload-invalid"');
    expect(invalidVi).toContain('role="alert"');
    expect(invalidVi).toContain(catalog('vi').docUploadPage.invalid);
    expect(invalidVi).toContain(catalog('vi').docUploadPage.invalidNext);

    const invalidEn = renderPage('en', null);
    expect(invalidEn).toContain('data-testid="doc-upload-invalid"');
    expect(invalidEn).toContain(catalog('en').docUploadPage.invalid);

    expect(documentRequestViewOf(null, { isLoading: false, error: null, data: undefined })).toEqual({ kind: 'invalid' });
  });

  it('renders loading, rate-limited, error, quota-reached, and upload feedback alerts', () => {
    const loading = renderPage('vi', undefined);
    expect(loading).toContain('aria-label="Đang tải"');

    const rateLimited = renderView({ state: { kind: 'rateLimited' }, onRetry: () => undefined }, 'vi');
    expect(rateLimited).toContain('data-testid="doc-upload-rate-limited"');
    expect(rateLimited).toContain('Thử lại');

    const failed = renderView({ state: { kind: 'error' }, onRetry: () => undefined }, 'en');
    expect(failed).toContain('data-testid="doc-upload-error"');
    expect(failed).toContain('Try again');

    const full = renderView({
      state: { kind: 'ok', view: sampleView({ uploadCount: 20, maxUploads: 20 }) },
      uploadError: 'Tệp vượt quá giới hạn 10 MB.',
      uploadSuccess: 'Đã tiếp nhận tệp "hd.pdf".',
    }, 'vi');
    expect(full).toContain('data-testid="doc-upload-quota-reached"');
    expect(full).toContain('data-testid="doc-upload-feedback-error"');
    expect(full).toContain('role="alert"');
    expect(full).toContain('data-testid="doc-upload-feedback-success"');
    expect(full).toContain('role="status"');
    expect(full).toMatch(/tabindex="-1"[^>]*role="alert"/);
    expect(full).toMatch(/tabindex="-1"[^>]*role="status"/);

    const idle = { isLoading: false, data: undefined };
    expect(documentRequestViewOf(TOKEN, { ...idle, error: new ApiError('RATE_LIMITED', 429, null) })).toEqual({ kind: 'rateLimited' });
    expect(documentRequestViewOf(TOKEN, { ...idle, error: new ApiError('HTTP_500', 500, null) })).toEqual({ kind: 'error' });
    expect(documentRequestViewOf(TOKEN, { isLoading: true, error: null, data: undefined })).toEqual({ kind: 'loading' });
    expect(documentRequestViewOf(TOKEN, { isLoading: false, error: null, data: null })).toEqual({ kind: 'invalid' });
  });

  it('hides sr-only file inputs with aria-hidden, puts contextual aria-label on visible item buttons, and guards drag-leave flicker (#9826)', () => {
    const htmlVi = renderPage('vi', sampleView());
    const fileInputs = htmlVi.match(/<input[^>]*type="file"[^>]*>/g) ?? [];
    expect(fileInputs.length).toBeGreaterThanOrEqual(2);
    for (const input of fileInputs) {
      expect(input).toContain('aria-hidden="true"');
      expect(input).not.toContain('aria-label=');
    }
    expect(htmlVi).toMatch(/<button[^>]*aria-label="Tải lên chứng từ cho giao dịch Thanh toan hoa don 001"/);

    const htmlEn = renderPage('en', sampleView());
    expect(htmlEn).toMatch(/<button[^>]*aria-label="Upload document for transaction Thanh toan hoa don 001"/);

    const source = readFileSync(new URL('../src/routes/document-request-upload.tsx', import.meta.url), 'utf8');
    expect(source).toContain('if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;');
    expect(source).toContain('errorBannerRef.current.scrollIntoView');
    expect(source).toContain('successBannerRef.current.scrollIntoView');
  });

  it('wires noindex meta tag while open and removes it on cleanup', () => {
    const source = readFileSync(new URL('../src/routes/document-request-upload.tsx', import.meta.url), 'utf8');
    expect(source).toContain('useEffect(() => addNoindexMeta(document), [])');
    const head: unknown[] = [];
    let removed = 0;
    const doc = {
      createElement: () => ({ name: '', content: '', remove: () => void (removed += 1) }),
      head: { appendChild: (node: unknown) => void head.push(node) },
    };
    const cleanup = addNoindexMeta(doc);
    expect(head).toHaveLength(1);
    expect(head[0]).toMatchObject({ name: 'robots', content: 'noindex,nofollow' });
    cleanup();
    expect(removed).toBe(1);
  });

  it('extracts token strictly from URL hash fragment and never from query string', () => {
    const win = (globalThis as { window: { location: { hash: string; search: string } } }).window;
    win.location.hash = `#${TOKEN}`;
    win.location.search = '';
    expect(documentRequestTokenOfHash()).toBe(TOKEN);

    win.location.hash = '';
    win.location.search = `?token=${TOKEN}`;
    expect(documentRequestTokenOfHash()).toBeNull();

    win.location.hash = '#too-short';
    expect(documentRequestTokenOfHash()).toBeNull();

    win.location.hash = `#${TOKEN}`;
    win.location.search = '';
  });
});

describe('document-request-link helpers (#9726)', () => {
  const answer = (status: number, body: unknown = {}) =>
    vi.fn(async (..._args: Parameters<typeof fetch>) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
    );

  it('posts token in JSON body for view with no cookies and no Referer', async () => {
    const doFetch = answer(200, sampleView());
    const result = await loadDocumentRequestPublicView(TOKEN, doFetch as unknown as typeof fetch);
    expect(result).toEqual(sampleView());
    const [url, init] = doFetch.mock.calls[0]!;
    expect(String(url)).toBe('/api/finance/document-request/view');
    expect(String(url)).not.toContain(TOKEN);
    expect(String(url)).not.toContain('?');
    expect(init).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { 'content-type': 'application/json' },
    });
    expect(JSON.parse(String(init?.body))).toEqual({ token: TOKEN });
  });

  it('returns null on 404 and throws ApiError on 429/500 for view', async () => {
    expect(await loadDocumentRequestPublicView(TOKEN, answer(404) as unknown as typeof fetch)).toBeNull();
    const busy = await loadDocumentRequestPublicView(TOKEN, answer(429, { code: 'RATE_LIMITED' }) as unknown as typeof fetch).catch((e: unknown) => e);
    expect(busy).toBeInstanceOf(ApiError);
    expect(busy).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
  });

  it('posts multipart FormData with x-document-request-token header on upload', async () => {
    const doFetch = answer(201, { uploaded: true, itemId: '00000000-0000-4000-8000-000000000101', uploadCount: 3, maxUploads: 20 });
    const file = new File(['%PDF-1.4'], 'hoa-don.pdf', { type: 'application/pdf' });
    const res = await uploadDocumentRequestFile(
      { token: TOKEN, file, itemId: '00000000-0000-4000-8000-000000000101' },
      doFetch as unknown as typeof fetch,
    );
    expect(res).toEqual({ uploaded: true, itemId: '00000000-0000-4000-8000-000000000101', uploadCount: 3, maxUploads: 20 });
    const [url, init] = doFetch.mock.calls[0]!;
    expect(String(url)).toBe('/api/finance/document-request/upload');
    expect(init).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { 'x-document-request-token': TOKEN },
    });
    const body = init?.body as FormData;
    expect(body.get('token')).toBe(TOKEN);
    expect(body.get('itemId')).toBe('00000000-0000-4000-8000-000000000101');
    expect((body.get('file') as File).name).toBe('hoa-don.pdf');
  });

  it('validates file size and allowed extensions/MIME types before upload', () => {
    expect(validateDocumentRequestFile({ name: 'a.pdf', size: 0, type: 'application/pdf' })).toBe('empty');
    expect(validateDocumentRequestFile({ name: 'a.pdf', size: DOCUMENT_REQUEST_MAX_UPLOAD_BYTES + 1, type: 'application/pdf' })).toBe('too_large');
    expect(validateDocumentRequestFile({ name: 'malware.exe', size: 120, type: 'application/octet-stream' })).toBe('unsupported_type');
    expect(validateDocumentRequestFile({ name: 'invoice.pdf', size: 1024, type: 'application/pdf' })).toBeNull();
    expect(validateDocumentRequestFile({ name: 'receipt.jpg', size: 1024, type: 'image/jpeg' })).toBeNull();
    expect(validateDocumentRequestFile({ name: 'einvoice.xml', size: 1024, type: 'text/xml' })).toBeNull();
  });

  it('builds share URL with fragment token', () => {
    expect(documentRequestShareUrl('https://app.ludy.vn', TOKEN)).toBe(`https://app.ludy.vn/-/doc-upload#${TOKEN}`);
    expect(documentRequestShareUrl('https://app.ludy.vn/', TOKEN)).toBe(`https://app.ludy.vn/-/doc-upload#${TOKEN}`);
  });
});
