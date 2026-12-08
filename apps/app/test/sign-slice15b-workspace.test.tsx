// SPDX-License-Identifier: AGPL-3.0-only
// UI SSR & component tests for eSign Slice 15b (#7483):
// - Horizontal Documenso Folders bar (0 folders writer vs viewer, populated strip + breadcrumb)
// - Slim inline borderless ContractVaultBar + Starred filter pill with preserved testids
// - Decluttered 5-column Documents table (Title + Star + Folder chip, Recipient initials avatars, Status, Created, Actions + overflow menu)
// - MoveToFolderDialog deterministic AI-off suggestion + AiActionButton trigger
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeSummary, SignFolderSummary } from '../src/lib/sign-api.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      className?: string;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? ''),
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      ),
    useParams: () => ({ slug: 'acme' }),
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
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { SignFoldersBar } = await import('../src/components/sign/sign-folders-bar.tsx');
const { ContractVaultBar } = await import('../src/components/sign/contract-vault-bar.tsx');
const { buildClientDeterministicFolderSuggestion } = await import(
  '../src/components/sign/move-to-folder-dialog.tsx'
);
const { SignEnvelopesPage } = await import('../src/routes/sign-envelopes.tsx');

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi', qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_FOLDERS: SignFolderSummary[] = [
  {
    id: '01900000-0000-7000-8000-000000000101',
    name: 'Nhân sự',
    color: null,
    envelopeCount: 3,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  },
  {
    id: '01900000-0000-7000-8000-000000000102',
    name: 'Thuê mặt bằng',
    color: null,
    envelopeCount: 1,
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
  },
];

const SAMPLE_ENVELOPES: SignEnvelopeSummary[] = [
  {
    id: '01900000-0000-7000-8000-000000000201',
    title: 'Hợp đồng dịch vụ 2026',
    status: 'sent',
    routingMode: 'parallel',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: '01900000-0000-7000-8000-000000000301',
    inspectStatus: 'passed',
    sealStatus: null,
    certificateCode: 'CERT-HIDDEN-IN-ROW',
    pageCount: 4,
    expiresAt: null,
    sentAt: '2026-12-03T00:00:00.000Z',
    completedAt: null,
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'u-owner',
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    signerSummary: { total: 4, signed: 1, waitingForMe: false },
    folderId: SAMPLE_FOLDERS[0]!.id,
    folderName: SAMPLE_FOLDERS[0]!.name,
    starred: true,
    recipients: [
      { displayName: 'Nguyễn Văn An', initials: 'NA', status: 'signed', signerRole: 'signer' },
      { displayName: 'Trần Thị Bình', initials: 'TB', status: 'pending', signerRole: 'signer' },
      { displayName: 'Lê Minh Châu', initials: 'LC', status: 'declined', signerRole: 'signer' },
      { displayName: 'Phạm Quốc Dũng', initials: 'PD', status: 'waiting', signerRole: 'signer' },
    ],
  },
  {
    id: '01900000-0000-7000-8000-000000000202',
    title: 'Bản nháp chưa có người ký',
    status: 'draft',
    routingMode: 'sequential',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: '01900000-0000-7000-8000-000000000302',
    inspectStatus: 'passed',
    sealStatus: null,
    certificateCode: null,
    pageCount: 2,
    expiresAt: null,
    sentAt: null,
    completedAt: null,
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'u-owner',
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    signerSummary: { total: 0, signed: 0, waitingForMe: false },
    folderId: null,
    folderName: null,
    starred: false,
    recipients: [],
  },
];

describe('Slice 15b Documenso + eSign.com Workspace UI (#7483)', () => {
  it('renders SignFoldersBar compact dashed CTA for writers when empty, null for viewers, and horizontal strip with breadcrumb when populated', () => {
    const emptyWriter = renderLocale(
      <SignFoldersBar
        folders={[]}
        activeFolderId={null}
        canWrite={true}
        onSelectFolder={() => {}}
        onFoldersChanged={() => {}}
      />,
    );
    expect(emptyWriter).toContain('data-testid="sign-folders-bar"');
    expect(emptyWriter).toContain('data-testid="sign-create-folder-btn"');
    expect(emptyWriter).toContain('Tạo thư mục');

    const emptyViewer = renderLocale(
      <SignFoldersBar
        folders={[]}
        activeFolderId={null}
        canWrite={false}
        onSelectFolder={() => {}}
        onFoldersChanged={() => {}}
      />,
    );
    expect(emptyViewer).toBe('');

    const populated = renderLocale(
      <SignFoldersBar
        folders={SAMPLE_FOLDERS}
        activeFolderId={SAMPLE_FOLDERS[0]!.id}
        canWrite={true}
        onSelectFolder={() => {}}
        onFoldersChanged={() => {}}
      />,
    );
    expect(populated).toContain(`data-testid="sign-folder-tile-${SAMPLE_FOLDERS[0]!.id}"`);
    expect(populated).toContain('data-testid="sign-folder-breadcrumb"');
    expect(populated).toContain('data-testid="sign-clear-folder-filter-btn"');
    expect(populated).toContain('tabular-nums');
  });

  it('renders slim borderless ContractVaultBar with Starred pill and preserved selectors', () => {
    const html = renderLocale(
      <ContractVaultBar
        slug="acme"
        canAskVy={true}
        starredOnly={true}
        onToggleStarred={() => {}}
        initialPortfolioSummary={null}
      />,
    );
    expect(html).toContain('data-testid="sign-contract-vault-card"');
    expect(html).toContain('data-testid="sign-vault-question-input"');
    expect(html).toContain('data-testid="sign-vault-search-btn"');
    expect(html).toContain('data-testid="sign-vault-ask-btn"');
    expect(html).toContain('data-testid="sign-filter-starred-btn"');
    expect(html).toContain('aria-pressed="true"');
  });

  it('renders decluttered 5-column Documents table with star, folder chip, recipient initials avatars, and overflow menu', () => {
    const qc = new QueryClient();
    qc.setQueryData(['me', 'get'], {
      userId: 'u-owner',
      orgs: [{ orgId: 'o1', slug: 'acme', name: 'Acme', role: 'owner' }],
    });
    qc.setQueryData(['sign', 'folders', 'acme'], {
      items: SAMPLE_FOLDERS,
      unfiledCount: 1,
      starredCount: 1,
    });
    qc.setQueryData(['sign', 'envelopes', 'acme', 'all'], { items: SAMPLE_ENVELOPES });

    const html = renderLocale(<SignEnvelopesPage />, 'vi', qc);
    expect(html).toContain('data-testid="sign-folders-bar"');
    expect(html).toContain('data-testid="sign-filter-starred-btn"');
    expect(html).toContain('data-testid="sign-envelope-list"');
    expect(html).toContain(`data-testid="sign-row-star-${SAMPLE_ENVELOPES[0]!.id}"`);
    expect(html).toContain(`data-testid="sign-row-folder-chip-${SAMPLE_ENVELOPES[0]!.id}"`);
    expect(html).toContain(`data-testid="sign-row-menu-${SAMPLE_ENVELOPES[0]!.id}"`);
    expect(html).toContain('data-testid="sign-recipient-avatars"');
    expect(html).toContain('>NA<');
    expect(html).toContain('>TB<');
    expect(html).toContain('>LC<');
    expect(html).toContain('>+1<');
    expect(html).toContain('1/4');
    // Cut certificateCode from table rows (stays in PeekSheet and Detail).
    expect(html).not.toContain('CERT-HIDDEN-IN-ROW');
  });

  it('computes instant deterministic folder suggestion with AI off', () => {
    const existingMatch = buildClientDeterministicFolderSuggestion(
      { title: 'Hợp đồng thuê văn phòng Q1', sourceKind: 'standalone' },
      SAMPLE_FOLDERS,
      'vi',
    );
    expect(existingMatch.folderId).toBe(SAMPLE_FOLDERS[1]!.id);
    expect(existingMatch.suggestedName).toBe('Thuê mặt bằng');
    expect(existingMatch.proposedByAi).toBe(false);

    const newSuggestion = buildClientDeterministicFolderSuggestion(
      { title: 'Thỏa thuận NDA đối tác mới', sourceKind: 'standalone' },
      SAMPLE_FOLDERS,
      'vi',
    );
    expect(newSuggestion.folderId).toBeNull();
    expect(newSuggestion.suggestedName).toBe('Bảo mật');
  });
});
