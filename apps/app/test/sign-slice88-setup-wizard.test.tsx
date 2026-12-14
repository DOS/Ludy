// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 88 (#8764): Calm 2-step draft setup wizard & 1-click Self-Sign flow.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SETUP_MAX_EXTRA_DOCS,
  SETUP_MAX_RECIPIENTS,
  buildEnvelopePrepareStudioHref,
  canAddSetupExtraDoc,
  canAddSetupRecipient,
  computeSetupReadinessSuggestion,
  createEmptyRecipientDraft,
  createSelfSignDraft,
  deriveCurrentUserDisplayName,
  formatSetupFileSize,
  isBasicEmail,
  isSetupRecipientsDirty,
  normalizeSetupRecipients,
  reorderSetupRecipient,
  shouldOpenPrepareStudio,
  stripSignFileExtension,
  validateSetupRecipient,
  type SetupAdditionalDocument,
} from '../src/lib/sign-setup-wizard.ts';

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off', resetAt: null, percent: null }),
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const { closeLabel: _c, disablePointerDismissal: _d, onOpenChange: _o, open: _op, ...domProps } = rest;
      return createElement(tag, domProps, children);
    };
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

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'org-alpha',
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children}
    </a>
  ),
  useParams: () => ({ slug: 'org-alpha' }),
  useLocation: () => ({ pathname: '/org-alpha/sign/envelopes', searchStr: '' }),
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'org-alpha',
    orpc: {
      ai: {
        meter: {
          queryOptions: () => ({ queryKey: ['ai', 'meter', 'sign'], queryFn: async () => null, enabled: false }),
        },
      },
    },
  };
});

const { CreateEnvelopeDialog, submitCreateEnvelopeFromDialog } = await import('../src/routes/sign-envelopes.tsx');

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('sign-setup-wizard pure helpers (Slice 88)', () => {
  it('builds encoded Prepare Studio URL with ?studio=1', () => {
    expect(buildEnvelopePrepareStudioHref('acme vn', 'env/123')).toBe(
      '/acme%20vn/sign/envelopes/env%2F123?studio=1',
    );
  });

  it('strips pdf/docx extensions and formats file sizes cleanly', () => {
    expect(stripSignFileExtension('Hop-dong-Q1.PDF')).toBe('Hop-dong-Q1');
    expect(stripSignFileExtension('Phu-luc.docx')).toBe('Phu-luc');
    expect(formatSetupFileSize(0)).toBe('0 B');
    expect(formatSetupFileSize(512)).toBe('512 B');
    expect(formatSetupFileSize(4096)).toBe('4 KB');
    expect(formatSetupFileSize(2 * 1024 * 1024)).toBe('2.0 MB');
  });

  it('derives current user display name and pre-populates 1-click Self-Sign draft', () => {
    expect(deriveCurrentUserDisplayName({ displayName: 'Tran Minh', email: 'minh@example.com' }, 'Me')).toBe('Tran Minh');
    expect(deriveCurrentUserDisplayName({ displayName: '', email: 'lan@example.com' }, 'Me')).toBe('lan');
    expect(deriveCurrentUserDisplayName(null, 'Me')).toBe('Me');

    const draft = createSelfSignDraft({ displayName: 'Tran Minh', email: 'minh@example.com' }, 'Me');
    expect(draft).toEqual({
      localId: 'self-signer',
      name: 'Tran Minh',
      email: 'minh@example.com',
      phone: '',
      signerRole: 'signer',
      deliveryMode: 'link',
      routingOrder: 1,
      requireEmailOtp: false,
      isSelf: true,
    });
  });

  it('normalizes and reorders recipients for parallel and sequential routing', () => {
    const r1 = { ...createEmptyRecipientDraft(1, 'r1'), name: 'A' };
    const r2 = { ...createEmptyRecipientDraft(2, 'r2'), name: 'B' };
    const r3 = { ...createEmptyRecipientDraft(3, 'r3'), name: 'C' };

    expect(normalizeSetupRecipients([r1, r2], 'parallel').map((r) => r.routingOrder)).toEqual([1, 1]);
    expect(normalizeSetupRecipients([r1, r2, r3], 'sequential').map((r) => r.routingOrder)).toEqual([1, 2, 3]);

    const moved = reorderSetupRecipient([r1, r2, r3], 'r3', 'up', 'sequential');
    expect(moved.map((r) => `${r.localId}:${r.routingOrder}`)).toEqual(['r1:1', 'r3:2', 'r2:3']);
    // Out-of-bounds move is a safe no-op
    expect(reorderSetupRecipient([r1, r2], 'r1', 'up', 'sequential').map((r) => r.localId)).toEqual(['r1', 'r2']);
  });

  it('validates recipient drafts across delivery modes', () => {
    expect(isBasicEmail('a@example.com')).toBe(true);
    expect(isBasicEmail('not-an-email')).toBe(false);

    const base = createEmptyRecipientDraft(1, 'r1');
    expect(validateSetupRecipient(base)).toBe('name_required');
    expect(validateSetupRecipient({ ...base, name: 'An', deliveryMode: 'link' })).toBeNull();
    expect(validateSetupRecipient({ ...base, name: 'An', deliveryMode: 'email', email: '' })).toBe('email_required');
    expect(validateSetupRecipient({ ...base, name: 'An', deliveryMode: 'email', email: 'bad' })).toBe('invalid_email');
    expect(validateSetupRecipient({ ...base, name: 'An', deliveryMode: 'link', email: 'bad' })).toBe('invalid_email');
    expect(validateSetupRecipient({ ...base, name: 'An', deliveryMode: 'email', email: 'an@example.com' })).toBeNull();
  });

  it('computes deterministic Vy readiness suggestions with AI off', () => {
    expect(
      computeSetupReadinessSuggestion({
        hasPrimaryFile: true,
        additionalFileCount: 0,
        anyDocxConverting: true,
        selfSignMode: false,
        recipients: [],
      }),
    ).toMatchObject({ kind: 'docx_converting', readyForStudio: false });

    expect(
      computeSetupReadinessSuggestion({
        hasPrimaryFile: false,
        additionalFileCount: 0,
        anyDocxConverting: false,
        selfSignMode: false,
        recipients: [],
      }),
    ).toMatchObject({ kind: 'add_document', readyForStudio: false });

    expect(
      computeSetupReadinessSuggestion({
        hasPrimaryFile: true,
        additionalFileCount: 1,
        anyDocxConverting: false,
        selfSignMode: true,
        recipients: [createSelfSignDraft({ displayName: 'An' }, 'Me')],
      }),
    ).toMatchObject({ kind: 'self_sign_ready', documentCount: 2, recipientCount: 1, readyForStudio: true });

    expect(
      computeSetupReadinessSuggestion({
        hasPrimaryFile: true,
        additionalFileCount: 0,
        anyDocxConverting: false,
        selfSignMode: false,
        recipients: [],
      }),
    ).toMatchObject({ kind: 'add_signer_or_self', documentCount: 1, recipientCount: 0, readyForStudio: true });

    expect(
      computeSetupReadinessSuggestion({
        hasPrimaryFile: true,
        additionalFileCount: 0,
        anyDocxConverting: false,
        selfSignMode: false,
        recipients: [{ ...createEmptyRecipientDraft(1, 'r1'), name: 'Binh' }],
      }),
    ).toMatchObject({ kind: 'multi_signer_ready', documentCount: 1, recipientCount: 1, readyForStudio: true });
  });

  it('routes to inline detail for zero-recipient default submit and ?studio=1 for studio/self-sign/pre-added signers', () => {
    expect(shouldOpenPrepareStudio({ studioRequested: false, selfSignMode: false, populatedRecipientCount: 0 })).toBe(
      false,
    );
    expect(shouldOpenPrepareStudio({ studioRequested: true, selfSignMode: false, populatedRecipientCount: 0 })).toBe(
      true,
    );
    expect(shouldOpenPrepareStudio({ studioRequested: false, selfSignMode: true, populatedRecipientCount: 0 })).toBe(
      true,
    );
    expect(shouldOpenPrepareStudio({ studioRequested: false, selfSignMode: false, populatedRecipientCount: 1 })).toBe(
      true,
    );
  });

  it('enforces SIGN_MAX_PACKET_DOCS and SIGN_MAX_SIGNERS caps and keeps untouched initial Self-Sign clean', () => {
    expect(SETUP_MAX_EXTRA_DOCS).toBe(4);
    expect(canAddSetupExtraDoc(3)).toBe(true);
    expect(canAddSetupExtraDoc(4)).toBe(false);

    expect(SETUP_MAX_RECIPIENTS).toBe(50);
    expect(canAddSetupRecipient(49)).toBe(true);
    expect(canAddSetupRecipient(50)).toBe(false);

    const selfDraft = createSelfSignDraft({ displayName: 'Tran Minh', email: 'minh@example.com' }, 'Me');
    expect(isSetupRecipientsDirty([selfDraft], selfDraft)).toBe(false);
    expect(isSetupRecipientsDirty([{ ...selfDraft, name: 'Edited' }], selfDraft)).toBe(true);
    expect(isSetupRecipientsDirty([selfDraft], null)).toBe(true);
  });
});

describe('submitCreateEnvelopeFromDialog post-create setup orchestration (Slice 88)', () => {
  it('creates envelope with message/reminders, attaches extra documents, and adds normalized signers', async () => {
    const primaryPdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'main.pdf', { type: 'application/pdf' });
    const extraPdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'appendix.pdf', { type: 'application/pdf' });
    const extraDocs: SetupAdditionalDocument[] = [
      { localId: 'extra-1', file: extraPdf, kind: 'pdf', status: 'ready', converted: null, error: null },
    ];
    const recipients = [
      { ...createEmptyRecipientDraft(1, 'r1'), name: 'Nguyen An', email: 'an@example.com', deliveryMode: 'email' as const },
      { ...createEmptyRecipientDraft(2, 'r2'), name: 'Tran Binh', deliveryMode: 'link' as const },
    ];

    const uploadPdf = vi.fn().mockResolvedValueOnce({ fileId: 'file-main' }).mockResolvedValueOnce({ fileId: 'file-extra' });
    const createEnvelope = vi.fn().mockResolvedValue({ envelopeId: 'env-88' });
    const addEnvelopeDocument = vi.fn().mockResolvedValue({ documentId: 'doc-2' });
    const addSigner = vi.fn().mockResolvedValue({ signerId: 'sig-1' });

    const outcome = await submitCreateEnvelopeFromDialog({
      title: 'Service Agreement',
      file: primaryPdf,
      converted: null,
      subject: 'Please sign',
      message: 'Due Friday',
      routingMode: 'sequential',
      autoRemindBeforeExpiry: true,
      additionalDocs: extraDocs,
      recipients,
      docxRequiredMessage: 'PDF required',
      uploadPdf,
      createEnvelope,
      addEnvelopeDocument,
      addSigner,
    });

    expect(outcome.cancelled).toBe(false);
    if (!outcome.cancelled) {
      expect(outcome.created.envelopeId).toBe('env-88');
      expect(outcome.partialSetupWarning).toBeUndefined();
    }
    expect(createEnvelope).toHaveBeenCalledWith(
      {
        title: 'Service Agreement',
        routingMode: 'sequential',
        sourceFileId: 'file-main',
        subject: 'Please sign',
        message: 'Due Friday',
        autoRemindBeforeExpiry: true,
      },
      undefined,
      undefined,
    );
    expect(addEnvelopeDocument).toHaveBeenCalledWith(
      {
        envelopeId: 'env-88',
        sourceFileId: 'file-extra',
        title: 'appendix',
      },
      undefined,
      undefined,
    );
    expect(addSigner).toHaveBeenNthCalledWith(
      1,
      {
        envelopeId: 'env-88',
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Nguyen An',
        email: 'an@example.com',
        deliveryMode: 'email',
        requireEmailOtp: false,
      },
      undefined,
      undefined,
    );
    expect(addSigner).toHaveBeenNthCalledWith(
      2,
      {
        envelopeId: 'env-88',
        routingOrder: 2,
        signerRole: 'signer',
        name: 'Tran Binh',
        deliveryMode: 'link',
        requireEmailOtp: false,
      },
      undefined,
      undefined,
    );
  });

  it('keeps created draft and flags partialSetupWarning if an optional signer fails', async () => {
    const primaryPdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'main.pdf', { type: 'application/pdf' });
    const outcome = await submitCreateEnvelopeFromDialog({
      title: 'Draft',
      file: primaryPdf,
      converted: null,
      recipients: [createSelfSignDraft({ displayName: 'Me' }, 'Me')],
      docxRequiredMessage: 'PDF required',
      uploadPdf: vi.fn().mockResolvedValue({ fileId: 'file-1' }),
      createEnvelope: vi.fn().mockResolvedValue({ envelopeId: 'env-99' }),
      addSigner: vi.fn().mockRejectedValue(new Error('network glitch')),
    });

    expect(outcome.cancelled).toBe(false);
    if (!outcome.cancelled) {
      expect(outcome.created.envelopeId).toBe('env-99');
      expect(outcome.partialSetupWarning).toBe(true);
    }
  });
});

describe('CreateEnvelopeDialog SSR markup (Slice 88)', () => {
  it('renders calm 3-accordion setup wizard with E2E testids, empty live region, and zero title= tooltips in vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        <CreateEnvelopeDialog
          onClose={() => undefined}
          onCreated={() => undefined}
          currentUser={{ userId: 'u-1', displayName: 'Le Minh', email: 'minh@example.com' }}
        />,
        locale,
      );
      expect(html).toContain('data-testid="sign-create-dialog"');
      expect(html).toContain('data-testid="sign-upload-pdf-input"');
      expect(html).toContain('id="sign-new-title"');
      expect(html).toContain('data-testid="sign-create-submit-btn"');
      expect(html).toContain('data-testid="sign-create-next-studio-btn"');
      expect(html).toContain('data-testid="sign-setup-vy-bar"');
      expect(html).toContain('data-testid="sign-setup-section-documents"');
      expect(html).toContain('data-testid="sign-setup-section-recipients"');
      expect(html).toContain('data-testid="sign-setup-section-message"');
      // Empty-on-mount polite live region
      expect(html).toMatch(/data-testid="sign-setup-live-region"[^>]*><\/div>/);
      // Zero native title= tooltips
      expect(html).not.toMatch(/\stitle="/);
      // Hidden extra-doc file input excluded from Tab order
      expect(html).toContain('tabindex="-1"');
      // 44px touch targets present
      expect(html).toContain('min-h-11');
    }
  });

  it('pre-expands recipients section and pre-populates current user when initialSelfSign is true', () => {
    const html = renderWithIntl(
      <CreateEnvelopeDialog
        onClose={() => undefined}
        onCreated={() => undefined}
        initialSelfSign
        currentUser={{ userId: 'u-1', displayName: 'Le Minh', email: 'minh@example.com' }}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="sign-setup-self-sign-toggle"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('value="Le Minh"');
    expect(html).toContain('value="minh@example.com"');
  });
});
