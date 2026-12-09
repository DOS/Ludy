// SPDX-License-Identifier: AGPL-3.0-only
// Node SSR & unit tests for eSign Slice 18 (#7722):
//   - Viewed indicator tone/tooltip helpers and SignerPanel viewed/not-opened display
//   - Standalone 1-tap Zalo reminder copy button (without Social) & Smart Remind dialog integration
//   - Saved Signer Directory merge/dedupe helper & quick-pick button in SignerPanel
//   - EN/VI i18n command labels & UI strings coverage
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignSignerRecord } from '../src/lib/sign-api.ts';
import { buildSignZaloRemindDraft } from '../src/lib/sign-zalo-handoff.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ id: '01900000-0000-7000-8000-000000001801', slug: 'acme' }),
    useNavigate: () => vi.fn(),
  };
});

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
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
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

const { SignerPanel, mergeSignerDirectoryOptions } = await import('../src/components/sign/signer-panel.tsx');
const { SignSmartRemindDialog } = await import('../src/components/sign/sign-smart-remind-dialog.tsx');
const { formatRecipientAvatarTitle, recipientAvatarToneClass } = await import('../src/routes/sign-envelopes.tsx');

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function makeSigner(overrides: Partial<SignSignerRecord> = {}): SignSignerRecord {
  return {
    id: '01900000-0000-7000-8000-000000001811',
    userId: null,
    routingOrder: 1,
    signerRole: 'signer',
    roleLabel: null,
    name: 'Nguyen Van An',
    email: 'an@example.com',
    phone: '0900000001',
    deliveryMode: 'link',
    requireEmailOtp: false,
    status: 'viewed',
    tokenLastRemindedAt: null,
    preExpiryRemindedAt: null,
    preExpiryRemindStatus: null,
    autoReminderCount: 0,
    lastAutoRemindedAt: null,
    viewedAt: '2026-12-08T09:00:00.000Z',
    signedAt: null,
    declinedAt: null,
    declineReason: null,
    otpVerifiedAt: null,
    signatureKind: null,
    consentAcceptedAt: null,
    delegationCount: 0,
    delegatedFromName: null,
    delegatedFromEmail: null,
    delegationReason: null,
    createdAt: '2026-12-08T08:00:00.000Z',
    updatedAt: '2026-12-08T09:00:00.000Z',
    ...overrides,
  };
}

describe('eSign Slice 18 UI helpers & SSR (#7722)', () => {
  it('applies distinct accent ring for viewed recipient avatars and formats viewedAt tooltip', () => {
    expect(recipientAvatarToneClass('viewed')).toContain('bg-primary/15');
    expect(recipientAvatarToneClass('viewed')).toContain('ring-1');
    expect(recipientAvatarToneClass('signed')).toContain('bg-success/15');

    const withViewed = formatRecipientAvatarTitle(
      { displayName: 'Nguyen Van An', viewedAt: '2026-12-08T09:00:00.000Z' },
      (iso) => `Đã xem lúc ${iso}`,
    );
    expect(withViewed).toBe('Nguyen Van An · Đã xem lúc 2026-12-08T09:00:00.000Z');

    const withoutViewed = formatRecipientAvatarTitle(
      { displayName: 'Nguyen Van An', viewedAt: null },
      (iso) => `Đã xem lúc ${iso}`,
    );
    expect(withoutViewed).toBe('Nguyen Van An');
  });

  it('merges and deduplicates past signers with CRM contacts (preferring past signer)', () => {
    const merged = mergeSignerDirectoryOptions(
      [
        { name: 'Nguyen Van An', email: 'an@example.com', phone: '0900000001' },
        { name: 'Tran Thi Bich', email: null, phone: '0912345678' },
      ],
      [
        { name: '  nguyen van an ', email: 'AN@EXAMPLE.COM', phone: '0900000001' },
        { name: 'Le Minh Tuan', email: 'tuan@example.org', phone: '0999888777' },
      ],
    );
    expect(merged).toHaveLength(3);
    expect(merged[0]).toMatchObject({ name: 'Nguyen Van An', source: 'past' });
    expect(merged[1]).toMatchObject({ name: 'Tran Thi Bich', source: 'past' });
    expect(merged[2]).toMatchObject({ name: 'Le Minh Tuan', source: 'crm' });
  });

  it('renders viewed time, not-opened label, and standalone Zalo reminder copy button in SignerPanel', () => {
    const viewedSigner = makeSigner({
      id: 'signer-viewed',
      name: 'Signer Viewed',
      status: 'viewed',
      viewedAt: '2026-12-08T09:00:00.000Z',
    });
    const pendingSigner = makeSigner({
      id: 'signer-pending',
      name: 'Signer Pending',
      status: 'pending',
      viewedAt: null,
    });

    const html = renderWithIntl(
      <SignerPanel
        envelopeStatus="sent"
        routingMode="parallel"
        signers={[viewedSigner, pendingSigner]}
        activeSignerId={viewedSigner.id}
        onSelectSigner={() => {}}
        onChangeRoutingMode={() => {}}
        onAddSigner={async () => {}}
        onRemoveSigner={async () => {}}
        onMoveSigner={async () => {}}
        onCopyZaloReminder={async () => {}}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="signer-viewed-at-signer-viewed"');
    expect(html).toContain('Đã xem');
    expect(html).toContain('data-testid="signer-not-opened-signer-pending"');
    expect(html).toContain('Chưa mở');
    expect(html).toContain('data-testid="signer-copy-zalo-reminder-signer-viewed"');
    expect(html).toContain('Nhắc Zalo');
  });

  it('renders directory quick-pick toggle in draft SignerPanel when directoryOptions is non-empty', () => {
    const html = renderWithIntl(
      <SignerPanel
        envelopeStatus="draft"
        routingMode="sequential"
        signers={[]}
        activeSignerId={null}
        directoryOptions={[
          { key: 'past:1', name: 'Nguyen Van An', email: 'an@example.com', phone: '0900000001', source: 'past' },
        ]}
        orgSlug="acme"
        onSelectSigner={() => {}}
        onChangeRoutingMode={() => {}}
        onAddSigner={async () => {}}
        onRemoveSigner={async () => {}}
        onMoveSigner={async () => {}}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="signer-directory-toggle"');
    expect(html).toContain('Chọn từ danh bạ');
  });

  it('renders standalone copy Zalo reminder button in SignSmartRemindDialog and supports customNote in buildSignZaloRemindDraft', () => {
    const emailSigner = makeSigner({
      id: 'signer-email',
      deliveryMode: 'email',
      status: 'pending',
      viewedAt: null,
    });
    const html = renderWithIntl(
      <SignSmartRemindDialog
        open
        onOpenChange={() => {}}
        envelopeId="01900000-0000-7000-8000-000000001801"
        docTitle="Hop dong dich vu"
        signers={[emailSigner]}
        onSend={async () => {}}
        onCopyZaloReminder={async () => {}}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="smart-remind-copy-zalo-btn"');
    expect(html).toContain('Chép tin nhắc Zalo');

    const draftWithVy = buildSignZaloRemindDraft({
      envelopeTitle: 'Hop dong dich vu',
      signerName: 'Nguyen Van An',
      signingUrl: 'https://app.ludy.vn/-/sign/AbCdEf123',
      customNote: 'Nhờ anh hoàn tất ký trong hôm nay để bên em kịp triển khai.',
      locale: 'vi',
    });
    expect(draftWithVy.fits).toBe(true);
    expect(draftWithVy.text).toContain('Nhờ anh hoàn tất ký trong hôm nay để bên em kịp triển khai.');
    expect(draftWithVy.text).toContain('https://app.ludy.vn/-/sign/AbCdEf123');
  });

  it('includes EN and VI command labels and UI keys for Slice 18', () => {
    expect(en.commands.sign.envelope.duplicate).toBeTruthy();
    expect(en.commands.sign.signer.directory).toBeTruthy();
    expect(viCatalog.commands.sign.envelope.duplicate).toBeTruthy();
    expect(viCatalog.commands.sign.signer.directory).toBeTruthy();

    expect(en.sign.actions.duplicate).toBeTruthy();
    expect(viCatalog.sign.actions.duplicate).toBe('Nhân bản');
    expect(en.sign.actions.copyZaloReminder).toBeTruthy();
    expect(viCatalog.sign.actions.copyZaloReminder).toBe('Nhắc Zalo');
    expect(en.sign.signer.directoryPickLabel).toBeTruthy();
    expect(viCatalog.sign.signer.directoryPickLabel).toBe('Chọn từ danh bạ');
  });
});
